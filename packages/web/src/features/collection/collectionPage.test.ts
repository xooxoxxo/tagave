/**
 * Physical collection (owner, 2026-10-28): the copies of one release are one
 * row, removing a record is Undo for a few seconds and then gone (no Removed
 * list), and there are no Physical only / Both lists: each row carries its
 * media and a drive when it is on disk.
 */
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { groupCopies, mediaOf } from './collectionGroups';
import { flushRemovals, hiddenRemovals, isPendingRemoval, scheduleRemoval, undoRemoval, UNDO_MS } from './collectionRemoval';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { PocketRow } from '../../lib/offline/pocketDb';
import { PocketCollectionList, PocketRecords, pocketPage, pocketRecordLine } from './CollectionPage';

const source = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const copy = (id: string, discogsReleaseId: number, duplicateOf: string | null = null, pushState: string | null = 'synced') => ({ id, discogsReleaseId, duplicateOf, pushState });

describe('collection rows: one per release', () => {
  it('records a linked app sent without a Discogs release are a row each, never one row of copies', () => {
    const groups = groupCopies([{ id: 'r1', discogsReleaseId: null, duplicateOf: null }, { id: 'r2', discogsReleaseId: null, duplicateOf: null }, copy('a', 1)]);
    expect(groups.map((g) => g.copies.map((c) => c.id))).toEqual([['r1'], ['r2'], ['a']]);
  });

  it('two copies of a release are one row, the kept copy leading, the accidental extra noted', () => {
    const groups = groupCopies([copy('a', 1), copy('b', 2), copy('c', 1, 'a')]);
    expect(groups.map((g) => g.lead.id)).toEqual(['a', 'b']);
    expect(groups[0]!.copies.map((c) => c.id)).toEqual(['a', 'c']);
    expect(groups[0]!.extras.map((c) => c.id)).toEqual(['c']);
    expect(groups[1]!.extras).toEqual([]);
  });

  it('the extra listed first still does not lead, and the row sits where its lead does', () => {
    const groups = groupCopies([copy('new', 5, 'old'), copy('x', 6), copy('old', 5)]);
    expect(groups.map((g) => g.lead.id)).toEqual(['x', 'old']);
    expect(groups[1]!.copies.map((c) => c.id)).toEqual(['old', 'new']);
    // removing the extra leaves the order as it was
    expect(groupCopies([copy('new', 5, 'old'), copy('x', 6), copy('old', 5)], new Set(['new'])).map((g) => g.lead.id)).toEqual(['x', 'old']);
  });

  it('a record waiting out its Undo, or on its way off Discogs, is not listed', () => {
    const groups = groupCopies([copy('a', 1), copy('c', 1, 'a'), copy('d', 3, null, 'removing')], new Set(['c']));
    expect(groups).toHaveLength(1);
    expect(groups[0]!.copies.map((c) => c.id)).toEqual(['a']);
  });

  it('one marker per medium', () => {
    expect(mediaOf('2×Vinyl, CD')).toEqual(['2×Vinyl', 'CD']);
    expect(mediaOf('2×CD')).toEqual(['2×CD']);
    expect(mediaOf(null)).toEqual([]);
  });
});

describe('removing a record: Undo, then gone', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('hides at once and sends nothing until the Undo window is over', async () => {
    vi.useFakeTimers();
    const commit = vi.fn(async () => undefined);
    scheduleRemoval('r1', commit, vi.fn());
    expect(hiddenRemovals().has('r1')).toBe(true);
    vi.advanceTimersByTime(UNDO_MS - 1);
    expect(commit).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(commit).toHaveBeenCalledWith({ keepalive: false });
    await vi.runAllTimersAsync();
    // the list has refetched without it: no longer held hidden
    expect(hiddenRemovals().has('r1')).toBe(false);
    expect(isPendingRemoval('r1')).toBe(false);
  });

  it('Undo brings it back and nothing is ever sent', () => {
    vi.useFakeTimers();
    const commit = vi.fn(async () => undefined);
    scheduleRemoval('r2', commit, vi.fn());
    expect(undoRemoval('r2')).toBe(true);
    expect(hiddenRemovals().has('r2')).toBe(false);
    vi.advanceTimersByTime(UNDO_MS * 2);
    expect(commit).not.toHaveBeenCalled();
    expect(undoRemoval('r2')).toBe(false);
  });

  it('a removal the server refuses shows the record again and says so', async () => {
    vi.useFakeTimers();
    const onFailed = vi.fn();
    scheduleRemoval('r3', async () => { throw { detail: 'nope' }; }, onFailed);
    await vi.advanceTimersByTimeAsync(UNDO_MS);
    expect(onFailed).toHaveBeenCalledWith({ detail: 'nope' });
    expect(hiddenRemovals().has('r3')).toBe(false);
  });

  it('leaving the page sends what is still waiting, with keepalive', () => {
    vi.useFakeTimers();
    const commit = vi.fn(async () => undefined);
    scheduleRemoval('r4', commit, vi.fn());
    flushRemovals();
    expect(commit).toHaveBeenCalledWith({ keepalive: true });
    expect(isPendingRemoval('r4')).toBe(false);
  });
});

describe('the page', () => {
  const tsx = source('./CollectionPage.tsx');

  it('lists every record, Shelf without files (Record Store Mode), Unmapped and (while any) Duplicates: no Both or Removed', () => {
    expect(tsx).toMatch(/\{ key: 'active', label: 'All' \}/);
    expect(tsx).toMatch(/key: 'physical_only', label: 'Shelf without files'/);
    expect(tsx).toMatch(/key: 'unmapped', label: 'Unmapped'/);
    expect(tsx).not.toMatch(/Physical only'|label: 'Both'|label: 'Removed'/);
  });

  it('removing asks nothing and offers Undo for the window', () => {
    expect(tsx).toMatch(/scheduleRemoval\(/);
    expect(tsx).toMatch(/action: \{ label: 'Undo', onClick: \(\) => void undoRemoval\(target\.id\) \}, durationMs: UNDO_MS/);
    expect(tsx).not.toMatch(/Remove the duplicate copy\?/);
  });

  it('copies and media are small badges on the facts line; "I own both" lives in the row menu', () => {
    expect(tsx).toMatch(/<Badge size="sm" tone=\{extra \? 'warning' : 'neutral'\}>\{copies\.length\} copies<\/Badge>/);
    expect(tsx).toMatch(/mediaOf\(item\.format\)\.map\(\(m\) => <Badge key=\{m\} size="sm">/);
    expect(tsx).toMatch(/key: 'keep-both', label: 'I own both'/);
    expect(tsx).not.toMatch(/>I own both<\/Button>/);
    const css = source('./CollectionPage.module.css');
    expect(css).toMatch(/\.details \{[^}]*align-items: baseline;/);
    expect(css).not.toMatch(/\.flag/);
  });

  it('the Discogs credit stays', () => {
    expect(tsx).toMatch(/Data provided by <a href="https:\/\/www\.discogs\.com"/);
  });
});

describe('offline: the records from the pocket index', () => {
  const pocket = (fields: Partial<PocketRow> & Pick<PocketRow, 'id'>): PocketRow => ({
    key: `lib:${fields.id}`, libraryId: 'lib', kind: 'physical', bucket: 0, title: null, artist: null, year: null,
    releaseGroupId: null, quality: null, formatLabel: null, shelfLocation: null, barcode: null, lookup: [], hasLocal: false, search: '',
    ...fields,
  });

  it('a record\'s line is its format and shelf, missing parts dropped', () => {
    expect(pocketRecordLine(pocket({ id: 'p1', formatLabel: 'Vinyl', shelfLocation: 'B3' }))).toBe('Vinyl · Shelf B3');
    expect(pocketRecordLine(pocket({ id: 'p2', formatLabel: 'Vinyl' }))).toBe('Vinyl');
    expect(pocketRecordLine(pocket({ id: 'p3', shelfLocation: 'A1' }))).toBe('Shelf A1');
    expect(pocketRecordLine(pocket({ id: 'p4' }))).toBe('');
  });

  it('lists title, artist, format and shelf, and On disk, with no actions', () => {
    const html = renderToStaticMarkup(createElement(PocketCollectionList, {
      rows: [
        pocket({ id: 'p1', title: 'OK Computer', artist: 'Radiohead', formatLabel: 'Vinyl', shelfLocation: 'B3', hasLocal: true }),
        pocket({ id: 'p2', title: 'Kid A', artist: 'Radiohead', formatLabel: 'CD' }),
      ],
    }));
    expect(html).toContain('OK Computer');
    expect(html).toContain('Radiohead');
    expect(html).toContain('Vinyl · Shelf B3');
    expect(html.match(/On disk/g)).toHaveLength(1);
    expect(html).not.toMatch(/<button|<a /);
    expect(html).not.toContain('—');
  });
});

describe('the Scan button', () => {
  it('is the barcode icon in the phone header, its word on a desktop', async () => {
    const { ScanButton, HEADER_PHONE_QUERY } = await import('./CollectionPage');
    expect(HEADER_PHONE_QUERY).toBe('(max-width: 640px)');
    const phone = renderToStaticMarkup(createElement(ScanButton, { narrow: true, onClick: () => undefined }));
    expect(phone).toContain('aria-label="Scan a barcode"');
    expect(phone).toContain('<svg');
    expect(phone).not.toMatch(/>Scan</);
    const desktop = renderToStaticMarkup(createElement(ScanButton, { narrow: false, onClick: () => undefined }));
    expect(desktop).toMatch(/>Scan</);
    expect(desktop).not.toContain('<svg');
  });
});

describe('the sheets', () => {
  it('stay at the same place whether the pocket list or the full page shows', async () => {
    const { withSheets } = await import('./CollectionPage');
    const drawer = createElement('i', { id: 'drawer' });
    const scanner = createElement('i', { id: 'scanner' });
    const pocket = withSheets(createElement('section', null, 'pocket'), drawer, scanner);
    const full = withSheets(createElement('section', null, 'full'), drawer, scanner);
    const kids = (el: ReturnType<typeof withSheets>) => (el.props as { children: unknown[] }).children;
    expect(kids(pocket)).toHaveLength(3);
    expect(kids(pocket)[1]).toBe(drawer);
    expect(kids(full)[1]).toBe(drawer);
    expect(kids(pocket)[2]).toBe(scanner);
    expect(kids(full)[2]).toBe(scanner);
    // not opened yet: the place is still held
    expect((withSheets('page', false, false).props as { children: unknown[] }).children).toEqual(['page', false, false]);
  });
});

describe('the scanner on the page', () => {
  const tsx = source('./CollectionPage.tsx');

  it('Scan is for anyone who reads the catalog; adding from it needs library.edit', () => {
    expect(tsx).toMatch(/const canScan = useCan\('catalog\.read'\);/);
    expect(tsx).toMatch(/const scanAction = canScan && <ScanButton/);
    expect(tsx).toMatch(/<BarcodeScannerSheet libraryId=\{libraryId\} canEdit=\{canCare\}/);
  });

  it('the offline list runs in a tab that went offline in place (offlineFirst, not paused)', () => {
    expect(tsx).toMatch(/queryKey: \['pocket-collection'[^\n]*\n\s*networkMode: 'offlineFirst',/);
  });
});

describe('the offline list: pages of 50, the search over every record', () => {
  const rec = (n: number, title = `Record ${n}`): PocketRow => ({
    key: `l:${n}`, libraryId: 'l', id: `r${n}`, kind: 'physical', bucket: 0, title, artist: 'Robin', year: null, releaseGroupId: null,
    quality: null, formatLabel: 'Vinyl', shelfLocation: null, barcode: null, lookup: [], hasLocal: false, search: `${title} robin`.toLowerCase(),
  });
  const many = [...Array.from({ length: 119 }, (_, n) => rec(n)), rec(119, 'Zebra Crossing')];

  it('shows the first 50 and says there is more, as the online list does', () => {
    const page = pocketPage(many, '', 50);
    expect(page.rows).toHaveLength(50);
    expect(page.more).toBe(true);
    expect(pocketPage(many, '', 150)).toMatchObject({ more: false });
    expect(pocketPage(many, '', 150).rows).toHaveLength(120);
  });

  it('a search reaches a record past the first page', () => {
    const page = pocketPage(many, 'zebra', 50);
    expect(page.rows.map((r) => r.id)).toEqual(['r119']);
    expect(page.more).toBe(false);
  });

  it('renders 50 rows and Show more, not every record', () => {
    const html = renderToStaticMarkup(createElement(PocketRecords, { records: many }));
    expect(html.match(/<li /g)).toHaveLength(50);
    expect(html).toContain('Show more');
    expect(html).toContain('aria-label="Search records"');
    expect(renderToStaticMarkup(createElement(PocketRecords, { records: many.slice(0, 3) }))).not.toContain('Show more');
  });
});

