/**
 * The Listening ledger (/listening): the window picker and its address, the
 * headline numbers, the cover shelf and ranked lists with their links, the
 * release-year strip, the timeline sheet's days and Show more, and an empty
 * window that still says something.
 */
import { readFileSync } from 'node:fs';
import type { ReactNode } from 'react';
import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import type { ListeningLedgerTimelineItem, ListeningLedgerView } from '@tagave/shared';
import { formatHours, groupTimelineByDay, LedgerTimeline, ListeningLedgerPageView, pickerYears, summaryItems, timelinePillLabel, yearSlots, type ListeningLedgerPageViewProps } from './ListeningLedgerPage';
import { ledgerPath, ledgerPlaceholder, listeningLedgerKey, mergeLedgerPages, nextLedgerCursor } from './useListeningLedger';
import { openedHere, parseListeningSearch, readListeningSearch, searchForWindow, timelineEntryState, timelineNavigation, windowChoice } from './listeningSearch';

const noop = () => undefined;

const item = (id: string, occurredAt: string, over: Partial<ListeningLedgerTimelineItem> = {}): ListeningLedgerTimelineItem => ({
  id, kind: 'play', occurredAt, title: `Song ${id}`, artist: 'Mira Holloway', album: 'Salt Archive', localAlbumId: 'a1', coverUrl: null,
  durationMs: 200_000, tracksHeard: null, tracksTotal: null, format: null, source: 'web', ...over,
});

/** A local wall-clock time on a December 2026 day, as the API's ISO instant: the day groups hold in any time zone. */
const local = (day: number, h: number, m: number) => new Date(2026, 11, day, h, m).toISOString();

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
    { date: '2026-12-03', items: [item('e1', local(3, 21, 42)), item('e2', local(3, 0, 6), { kind: 'album_listen', format: 'digital' })] },
    { date: '2026-12-02', items: [item('e3', local(2, 23, 59), { kind: 'manual_listen', format: 'Vinyl', localAlbumId: null })] },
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

/**
 * What the page reads at `url`: a memory router whose /listening route uses
 * the app's own validateSearch, then the leaf match's search (what
 * useSearch({ strict: false }) hands useListeningSearch) through readListeningSearch.
 */
async function readAt(url: string) {
  const root = createRootRoute();
  const router = createRouter({
    routeTree: root.addChildren([
      createRoute({ getParentRoute: () => root, path: '/listening', validateSearch: (q: Record<string, unknown>) => parseListeningSearch(q) }),
    ]),
    history: createMemoryHistory({ initialEntries: [url] }),
  });
  await router.load();
  const matches = router.matchRoutes(router.state.location);
  const leaf = matches[matches.length - 1]!;
  return { raw: router.state.location.search as Record<string, unknown>, matched: leaf.search as Record<string, unknown>, read: readListeningSearch(leaf.search as Record<string, unknown>) };
}

describe('the address through the router', () => {
  it('an invalid ?window=week reads as this month, for the page and so for the API', async () => {
    const week = await readAt('/listening?window=week&view=grid');
    // the raw address keeps the word; the validated search the page reads overwrites it
    expect(week.raw['window']).toBe('week');
    expect(week.matched['window']).toBeUndefined();
    expect(week.matched['view']).toBeUndefined();
    expect(week.read).toEqual({ window: 'month', timeline: false });
    expect((await readAt('/listening?window=2024&view=timeline')).read).toEqual({ window: '2024', timeline: true });
    expect((await readAt('/listening')).read).toEqual({ window: 'month', timeline: false });
    // and the API is asked for the page's window
    expect(ledgerPath(week.read.window, undefined, null)).toBe('/me/listening/ledger?window=month&limit=30');
  });

  it('the sheet entry this page pushed keeps its marker after an album and Back; a direct link has none', () => {
    const history = createMemoryHistory({ initialEntries: ['/listening'] });
    history.push('/listening?view=timeline', timelineEntryState('month') as never);
    expect(openedHere(history.location.state, 'month')).toBe(true);
    history.push('/albums/a1');
    expect(openedHere(history.location.state, 'month')).toBe(false);
    history.back();
    expect(history.location.pathname).toBe('/listening');
    // the page remounts with no memory of its own, but the entry remembers: Close goes back, not replace
    expect(timelineNavigation('month', false, openedHere(history.location.state, 'month'))).toEqual({ action: 'back' });
    expect(openedHere(history.location.state, 'all')).toBe(false);
    const direct = createMemoryHistory({ initialEntries: ['/listening?view=timeline'] });
    expect(openedHere(direct.location.state, 'month')).toBe(false);
    expect(timelineNavigation('month', false, openedHere(direct.location.state, 'month'))).toEqual({ action: 'replace', search: {} });
  });

  it('the page pushes the marker with the entry that opens the sheet', () => {
    const page = readFileSync(new URL('./ListeningLedgerPage.tsx', import.meta.url), 'utf8');
    expect(page).toMatch(/nav\.action === 'push'\) go\(nav\.search, false, timelineEntryState\(window\)\)/);
    expect(page).toMatch(/openedHere\(entryState, window\)/);
  });
});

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

  it('opening the timeline adds a history entry; closing replaces it, so Back never reopens it', () => {
    expect(timelineNavigation('month', true, false)).toEqual({ action: 'push', search: { view: 'timeline' } });
    // closing a sheet this page opened takes its history entry back: Back then leaves the page
    expect(timelineNavigation('month', false, true)).toEqual({ action: 'back' });
    // a ?view=timeline link landed on: the address is replaced, no entry added
    expect(timelineNavigation('2024', false, false)).toEqual({ action: 'replace', search: { window: '2024' } });
  });

  it('a segment for month, year and all; the select for a calendar year', () => {
    expect(windowChoice('month')).toEqual({ segment: 'month', year: '' });
    expect(windowChoice('all')).toEqual({ segment: 'all', year: '' });
    expect(windowChoice('2024')).toEqual({ segment: null, year: '2024' });
  });

  it('asks the API for the window, the page size and the cursor', () => {
    expect(ledgerPath('month', undefined, null)).toBe('/me/listening/ledger?window=month&limit=30');
    expect(ledgerPath('2024', 'lib-1', 'c1')).toBe('/me/listening/ledger?window=2024&limit=30&libraryId=lib-1&cursor=c1');
    expect(ledgerPath('year', undefined, null, 'Europe/Amsterdam')).toBe('/me/listening/ledger?window=year&limit=30&tz=Europe%2FAmsterdam');
  });

  it('caches per person: the key names the user, and another person’s ledger is never a placeholder', () => {
    expect(listeningLedgerKey('u1', 'lib-1', 'month', 'UTC')).toEqual(['listening-ledger', 'u1', 'lib-1', 'month', 'UTC']);
    expect(listeningLedgerKey('u1', 'lib-1', 'month', 'UTC')).not.toEqual(listeningLedgerKey('u2', 'lib-1', 'month', 'UTC'));
    const previous = { pages: [FULL], pageParams: [null] };
    const same = { queryKey: listeningLedgerKey('u1', 'lib-1', 'year', 'UTC') };
    const other = { queryKey: listeningLedgerKey('u2', 'lib-1', 'month', 'UTC') };
    expect(ledgerPlaceholder('u1')(previous, same)).toBe(previous);
    expect(ledgerPlaceholder('u1')(previous, other)).toBeUndefined();
    expect(ledgerPlaceholder(undefined)(previous, same)).toBeUndefined();
    expect(ledgerPlaceholder('u1')(undefined, same)).toBeUndefined();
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

  it('a bookmarked year without listening is still the chosen year', async () => {
    expect(pickerYears([2026, 2024], '2020')).toEqual([2026, 2024, 2020]);
    expect(pickerYears([], '2020')).toEqual([2020]);
    expect(pickerYears([2026], 'month')).toEqual([2026]);
    const html = await withRouter(<ListeningLedgerPageView {...props({ ...ZERO, availableYears: [2026] }, { window: '2020' })} />);
    expect(html).toMatch(/<option value="2020" selected="">2020<\/option>/);
    const none = await withRouter(<ListeningLedgerPageView {...props(ZERO, { window: '2020' })} />);
    expect(none).toMatch(/<option value="2020" selected="">2020<\/option>/);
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

  it('the ranked lists keep their column names for screen readers only (shown on a phone)', async () => {
    const html = await withRouter(<ListeningLedgerPageView {...props(FULL)} />);
    expect(html.match(/<thead class="[^"]*rankHead/g)).toHaveLength(2);
  });

  it('artists link to the artist page, labels to the label page', async () => {
    const html = await withRouter(<ListeningLedgerPageView {...props(FULL)} />);
    expect(html).toContain('href="/artists/ar1"');
    expect(html).toContain('href="/labels/l1"');
    expect(text(html)).toMatch(/Fernhill Records 58/);
  });
});

describe('release years', () => {
  it('a slot for every year between the ends, empty where nothing was heard', () => {
    expect(yearSlots([{ year: 1974, count: 2 }, { year: 1977, count: 1 }])).toEqual([
      { year: 1974, count: 2 }, { year: 1975, count: 0 }, { year: 1976, count: 0 }, { year: 1977, count: 1 },
    ]);
    expect(yearSlots([])).toEqual([]);
  });

  it('bars for the eye, a list of years and plays for a screen reader, the total as plays', async () => {
    const html = await withRouter(<ListeningLedgerPageView {...props(FULL)} />);
    const bars = /<div[^>]*data-year-bars=""[^>]*>([\s\S]*?)<\/div>/.exec(html)?.[1] ?? '';
    expect(bars.match(/<i /g)).toHaveLength(2012 - 1975 + 1);
    expect(html).toMatch(/<div class="[^"]*" aria-hidden="true"><span[^>]*>1975<\/span>/);
    const list = /<ul[^>]*aria-label="Release years, 1975 to 2012"[^>]*>([\s\S]*?)<\/ul>/.exec(html)?.[1] ?? '';
    expect(text(list).trim()).toBe('1975: 4 plays 2012: 2 plays');
    const head = /id="ledger-years"[\s\S]*?<\/div>/.exec(html)?.[0] ?? '';
    expect(text(head)).toContain('6 plays');
    expect(text(head)).not.toContain('albums');
  });
});

describe('the timeline', () => {
  it('is a pill on the main view, never the list itself', async () => {
    const html = await withRouter(<ListeningLedgerPageView {...props(FULL)} />);
    expect(text(html)).toContain('Timeline · 2 days');
    expect(html).toMatch(/aria-haspopup="dialog"/);
    expect(html).not.toContain('Song e1');
  });

  it('claims no day total while more of the timeline waits', async () => {
    expect(timelinePillLabel(3, false)).toBe('Timeline');
    const html = await withRouter(<ListeningLedgerPageView {...props(FULL, { hasMore: true })} />);
    expect(text(html)).not.toMatch(/Timeline · /);
  });

  it('the pill waits for the chosen window: disabled while the previous window still shows', async () => {
    const html = await withRouter(<ListeningLedgerPageView {...props(FULL, { window: 'all', busy: true })} />);
    const pill = /<button[^>]*aria-haspopup="dialog"[^>]*>/.exec(html)?.[0] ?? '';
    expect(pill).toContain('disabled=""');
    const idle = /<button[^>]*aria-haspopup="dialog"[^>]*>/.exec(await withRouter(<ListeningLedgerPageView {...props(FULL)} />))?.[0] ?? '';
    expect(idle).not.toContain('disabled=""');
    const sheet = await withRouter(<LedgerTimeline days={groupTimelineByDay(FULL.timeline[0]!.items)} windowLabel="All time" hasMore loadingMore={false} loading onShowMore={noop} onClose={noop} />);
    expect(text(sheet)).toContain('Loading…');
    expect(text(sheet)).not.toContain('Song e1');
    expect(sheet).not.toContain('Show more');
  });

  it('counts days, one or many', () => {
    expect(timelinePillLabel(0)).toBe('Timeline · 0 days');
    expect(timelinePillLabel(1)).toBe('Timeline · 1 day');
    expect(timelinePillLabel(14)).toBe('Timeline · 14 days');
  });

  it('groups the items by their day, newest first, each day keeping its order', () => {
    const days = groupTimelineByDay(FULL.timeline.flatMap((d) => d.items));
    expect(days.map((d) => d.items.map((i) => i.id))).toEqual([['e1', 'e2'], ['e3']]);
    expect(days.map((d) => d.key)).toEqual(['2026-12-03', '2026-12-02']);
  });

  it('lists each day with its rows, and Show more while there is more', async () => {
    const days = groupTimelineByDay(FULL.timeline.flatMap((d) => d.items));
    const html = await withRouter(<LedgerTimeline days={days} windowLabel="This month" hasMore loadingMore={false} now={new Date(2026, 11, 4)} onShowMore={noop} onClose={noop} />);
    expect(html).toMatch(/<h2[^>]*>Timeline<\/h2>/);
    expect(text(html)).toContain('This month');
    expect(text(html)).not.toContain('This month · 2 days');
    // each day counts its entries (an album listen is one entry, however many tracks)
    expect(text(html)).toContain('Thu 3 Dec 2 entries');
    expect(text(html)).toContain('Wed 2 Dec 1 entry');
    expect(html.match(/<section/g)).toHaveLength(2);
    expect(text(html)).toContain('Song e1');
    expect(text(html)).toContain('Vinyl');
    expect(text(html)).toContain('Digital');
    expect(html).toContain('href="/albums/a1"');
    expect(html).toMatch(/>Show more</);
    expect(html).toMatch(/>Close</);
  });

  it('a row with an album is one link, the whole row', async () => {
    const days = groupTimelineByDay(FULL.timeline.flatMap((d) => d.items));
    const html = await withRouter(<LedgerTimeline days={days} windowLabel="This month" hasMore={false} loadingMore={false} onShowMore={noop} onClose={noop} />);
    const row = /<a[^>]*href="\/albums\/a1"[^>]*>([\s\S]*?)<\/a>/.exec(html)?.[1] ?? '';
    expect(row).toContain('Song e1');
    expect(row).toContain('Mira Holloway');
    // the logged record has no album page: a plain row
    expect(html.match(/href="\/albums\//g)).toHaveLength(2);
  });

  it('a failed Show more says Not loaded and offers Try again', async () => {
    const days = groupTimelineByDay(FULL.timeline.flatMap((d) => d.items));
    const html = await withRouter(<LedgerTimeline days={days} windowLabel="This month" hasMore loadingMore={false} moreError onShowMore={noop} onClose={noop} />);
    expect(html).toMatch(/role="alert"[^>]*>Not loaded</);
    expect(html).toMatch(/>Try again</);
    expect(html).not.toMatch(/>Show more</);
  });

  it('names the sheet by its visible heading', async () => {
    const html = await withRouter(<LedgerTimeline days={[]} windowLabel="All time" hasMore={false} loadingMore={false} onShowMore={noop} onClose={noop} />);
    expect(html).toMatch(/<h2 id="ledger-timeline-title"/);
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
      timeline: [{ date: '2026-12-02', items: [item('e4', local(2, 10, 0))] }, { date: '2026-11-30', items: [item('e5', local(30, 12, 0))] }],
      nextCursor: null,
    };
    const merged = mergeLedgerPages([FULL, second])!;
    expect(merged.summary).toEqual(FULL.summary);
    expect(merged.timeline.flatMap((d) => d.items.map((i) => i.id))).toEqual(['e1', 'e2', 'e3', 'e4', 'e5']);
    // a day split across two pages is one day again once grouped
    expect(groupTimelineByDay(merged.timeline.flatMap((d) => d.items)).map((d) => d.items.map((i) => i.id))).toEqual([['e1', 'e2'], ['e3', 'e4'], ['e5']]);
    expect(merged.nextCursor).toBeNull();
    expect(mergeLedgerPages([])).toBeNull();
  });
});

describe('the day headings follow the reference date', () => {
  it('a day of another year carries its year', async () => {
    const days = groupTimelineByDay(FULL.timeline.flatMap((d) => d.items));
    const later = await withRouter(<LedgerTimeline days={days} windowLabel="All time" hasMore={false} loadingMore={false} now={new Date(2027, 0, 5)} onShowMore={noop} onClose={noop} />);
    expect(text(later)).toContain('Thu 3 Dec 2026');
    const complete = await withRouter(<LedgerTimeline days={days} windowLabel="All time" hasMore={false} loadingMore={false} now={new Date(2026, 11, 4)} onShowMore={noop} onClose={noop} />);
    expect(text(complete)).toContain('All time · 2 days');
  });
});

describe('switching the window', () => {
  it('marks the page busy and dims it while the previous window still shows', async () => {
    const html = await withRouter(<ListeningLedgerPageView {...props(FULL, { window: 'all', busy: true })} />);
    expect(html).toMatch(/data-listening-ledger=""[^>]*aria-busy="true"|aria-busy="true"[^>]*data-listening-ledger=""/);
    const idle = await withRouter(<ListeningLedgerPageView {...props(FULL)} />);
    expect(idle).not.toContain('aria-busy="true"');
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
