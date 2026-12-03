/**
 * Record Store Mode: the copy form turns its text fields into the API's add
 * and patch bodies ('' clears a field, a price is cents), refuses what the API
 * would refuse before sending, says "Already owned on Vinyl (Shelf B3)" from a
 * lookup, and a Discogs copy keeps its title and format to Discogs.
 * Shelf without files: the Lidarr status line and when Get via Lidarr may ask.
 */
import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { BarcodeLookupView } from '@tagave/shared';
import { EMPTY_DRAFT, PhysicalCopyForm, addBody, addLookupView, centsOf, draftOf, draftProblem, formatOf, initialDraft, patchBody } from './PhysicalCopyDrawer';
import { canGetViaLidarrNow, lidarrActive, lidarrStatusOf, oneEachAlbum } from './CollectionPage';

const noop = () => undefined;

describe('the copy form', () => {
  it('reads a price as cents', () => {
    expect(centsOf('12.50')).toBe(1250);
    expect(centsOf('12,5')).toBe(1250);
    expect(centsOf(' ')).toBeNull();
    expect(centsOf('twelve')).toBeNaN();
  });

  it('refuses a missing title, a bad barcode, year, price or currency before sending', () => {
    expect(draftProblem(EMPTY_DRAFT, true)).toEqual({ field: 'title', message: 'Give the record a title' });
    expect(draftProblem(EMPTY_DRAFT, false)).toBeNull();
    const ok = { ...EMPTY_DRAFT, title: 'Field Tape' };
    expect(draftProblem({ ...ok, barcode: '!!' }, true)?.field).toBe('barcode');
    expect(draftProblem({ ...ok, year: '97' }, true)?.field).toBe('year');
    expect(draftProblem({ ...ok, purchasePrice: '1O' }, true)?.field).toBe('purchasePrice');
    expect(draftProblem({ ...ok, purchaseCurrency: 'EURO' }, true)?.field).toBe('purchaseCurrency');
  });

  it('adds a copy kept in tagave, placed by the picked pressing', () => {
    const body = addBody({ ...EMPTY_DRAFT, title: ' Yellow & Green ', artist: 'Baroness', year: '2012', shelfLocation: 'B3', purchasePrice: '24', purchaseCurrency: 'eur' },
      { releaseMbid: 'r-mbid', releaseGroupMbid: 'rg-mbid', discogsReleaseId: null });
    expect(body).toMatchObject({
      source: 'tagave', title: 'Yellow & Green', artist: 'Baroness', year: 2012, format: 'Vinyl', shelfLocation: 'B3',
      purchasePriceCents: 2400, purchaseCurrency: 'eur', releaseMbid: 'r-mbid', releaseGroupMbid: 'rg-mbid',
    });
    expect(body).not.toHaveProperty('discogsReleaseId');
  });

  it('a Discogs copy sends only what is its own to change; a linked app’s keeps its notes and grades', () => {
    const draft = draftOf({ id: 'c1', format: '2×Vinyl', basicInfo: { title: 'T', artists: ['A'], year: 1999 }, notes: 'n', shelfLocation: null, purchasePriceCents: 1999 });
    expect(draft).toMatchObject({ format: 'Vinyl', year: '1999', purchasePrice: '19.99', shelfLocation: '' });
    const edited = { ...draft, notes: 'new', shelfLocation: 'A1', title: 'T2' };
    expect(patchBody(edited, draft, false)).toEqual({ notes: 'new', shelfLocation: 'A1' });
    expect(patchBody(edited, draft, false, true)).toEqual({ shelfLocation: 'A1' });
    expect(patchBody(edited, draft, true)).toEqual({ notes: 'new', shelfLocation: 'A1', title: 'T2' });
  });

  it('reads a provider’s medium names as the form’s formats', () => {
    expect(['12" Vinyl', '2×7" Vinyl', 'Vinyl', 'Enhanced CD', '2×CD', 'Cassette', 'DVD', ''].map((f) => formatOf(f)))
      .toEqual(['Vinyl', 'Vinyl', 'Vinyl', 'CD', 'CD', 'Cassette', 'Other', 'Vinyl']);
  });

  it('sends only what the owner changed, so a field changed meanwhile keeps its new value', () => {
    const before = draftOf({ id: 'c1', format: 'Vinyl', basicInfo: { title: 'T' }, notes: 'n', mediaCondition: 'Mint (M)', shelfLocation: 'B3' });
    expect(patchBody(before, before, false)).toEqual({});
    expect(patchBody({ ...before, shelfLocation: 'C1' }, before, false)).toEqual({ shelfLocation: 'C1' });
    // a clear is a change: sent empty, which the API stores as null
    expect(patchBody({ ...before, notes: '' }, before, false)).toEqual({ notes: '' });
  });

  it('says what the library already has, then the pressings', () => {
    const view: BarcodeLookupView = {
      code: '5012394144777',
      physical: [{ itemId: 'c1', title: 'Yellow & Green', artist: 'Baroness', format: 'Vinyl', shelfLocation: 'B3' }],
      digital: [{ albumId: 'a1', title: 'Yellow & Green', artist: 'Baroness', quality: 'FLAC 24/96' }],
      candidates: [{
        source: 'musicbrainz', releaseMbid: 'm1', releaseGroupMbid: 'g1', discogsReleaseId: null, title: 'Yellow & Green', artist: 'Baroness',
        year: 2012, country: 'US', format: '2×Vinyl', label: 'Relapse', catalogNumber: 'RR 7155', ownedDigital: true, ownedPhysical: true, inWantlist: false,
      }],
      remote: { musicbrainz: 'ok', discogs: 'skipped' },
    };
    const html = renderToStaticMarkup(
      <PhysicalCopyForm mode="add" identityEditable initial={{ ...EMPTY_DRAFT, barcode: view.code }} lookup={{ pending: false, view, error: null }}
        onLookup={noop} onSubmit={noop} onCancel={noop} saving={false} error={null} />,
    );
    expect(html).toContain('Already owned on Vinyl (Shelf B3) · FLAC 24/96');
    expect(html).toContain('Baroness · 2012 · US · 2×Vinyl · Relapse RR 7155');
    expect(html).toContain('On the shelf');
    expect(html).toContain('>Use<');
    expect(html).not.toMatch(/—/);
  });

  it('a lookup speaks only for its own barcode, and a pressing owned by its release counts as owned', () => {
    const view: BarcodeLookupView = {
      code: '5012394144777', physical: [], digital: [],
      candidates: [{
        source: 'discogs', releaseMbid: null, releaseGroupMbid: null, discogsReleaseId: 42, title: 'Purple', artist: 'Baroness',
        year: 2015, country: null, format: 'Vinyl', label: null, catalogNumber: null, ownedDigital: false, ownedPhysical: true, inWantlist: false,
      }],
      remote: { musicbrainz: 'ok', discogs: 'ok' },
    };
    const render = (barcode: string) => renderToStaticMarkup(
      <PhysicalCopyForm mode="add" identityEditable initial={{ ...EMPTY_DRAFT, barcode }} lookup={{ pending: false, view, error: null }}
        onLookup={noop} onSubmit={noop} onCancel={noop} saving={false} error={null} />,
    );
    const same = render(view.code);
    expect(same).toContain('Already on your shelf');
    expect(same).not.toContain('Not in your library yet');
    // another barcode typed since: the old results are not shown, so they cannot be used for it
    const other = render('0602537148371');
    expect(other).not.toContain('Purple');
    expect(other).not.toContain('Already on your shelf');
  });

  it('a scanned barcode starts the add form, with the scanner’s lookup shown', () => {
    const scanned: BarcodeLookupView = {
      code: '0724384960650', physical: [], digital: [],
      candidates: [{
        source: 'musicbrainz', releaseMbid: 'c2', releaseGroupMbid: 'g2', discogsReleaseId: null, title: 'Kid A', artist: 'Radiohead',
        year: 2000, country: 'GB', format: 'CD', label: 'Parlophone', catalogNumber: null, ownedDigital: true, ownedPhysical: false, inWantlist: false,
      }],
      remote: { musicbrainz: 'ok', discogs: 'skipped' },
    };
    const draft = initialDraft(null, '0724384960650');
    expect(draft).toEqual({ ...EMPTY_DRAFT, barcode: '0724384960650' });
    expect(initialDraft(null)).toEqual(EMPTY_DRAFT);
    // the drawer's own lookups come first; before them, the scanner's
    expect(addLookupView(null, null, scanned)).toBe(scanned);
    expect(addLookupView(null, { ...scanned, candidates: [] }, scanned)?.candidates).toEqual([]);
    const html = renderToStaticMarkup(
      <PhysicalCopyForm mode="add" identityEditable initial={draft} lookup={{ pending: false, view: addLookupView(null, null, scanned), error: null }}
        onLookup={noop} onSubmit={noop} onCancel={noop} saving={false} error={null} />,
    );
    expect(html).toContain('value="0724384960650"');
    expect(html).toContain('Kid A');
    expect(html).toContain('Already on disk');
  });

  it('a Discogs copy shows its title, not a field for it, and says where notes go', () => {
    const html = renderToStaticMarkup(
      <PhysicalCopyForm mode="edit" identityEditable={false} discogsCopy initial={{ ...EMPTY_DRAFT, title: 'Purple', artist: 'Baroness' }}
        onSubmit={noop} onCancel={noop} saving={false} error={null} />,
    );
    expect(html).not.toContain('>Title');
    expect(html).toContain('Purple');
    expect(html).toContain('Notes and grades also change on Discogs');
    expect(html).not.toContain('Look up');
  });
});

describe('Shelf without files', () => {
  it('the album’s Lidarr state in one quiet line', () => {
    expect(lidarrStatusOf(null)).toBeNull();
    expect(lidarrStatusOf({ state: 'wanted', progress: null })).toEqual({ label: 'Requested', tone: 'dew' });
    expect(lidarrStatusOf({ state: 'downloading', progress: 45 })).toEqual({ label: 'Downloading 45%', tone: 'dew' });
    expect(lidarrStatusOf({ state: 'not_found', progress: null })).toEqual({ label: 'Not found', tone: 'warn' });
    expect(lidarrStatusOf({ state: 'done', progress: null })).toEqual({ label: 'In library', tone: 'ok' });
  });

  it('Get via Lidarr asks only for a known album not already on its way', () => {
    expect(canGetViaLidarrNow({ releaseGroupId: null, lidarr: null })).toBe(false);
    expect(canGetViaLidarrNow({ releaseGroupId: 'rg', lidarr: null })).toBe(true);
    expect(canGetViaLidarrNow({ releaseGroupId: 'rg', lidarr: { state: 'downloading', progress: 3 } })).toBe(false);
    expect(canGetViaLidarrNow({ releaseGroupId: 'rg', lidarr: { state: 'not_found', progress: null } })).toBe(true);
    // a Discogs-only album has no MusicBrainz id for Lidarr to ask by
    expect(canGetViaLidarrNow({ releaseGroupId: 'rg', lidarr: null, lidarrGettable: false })).toBe(false);
  });

  it('asks Lidarr once per album, and keeps refreshing while a request moves', () => {
    expect(oneEachAlbum([{ releaseGroupId: 'a' }, { releaseGroupId: 'a' }, { releaseGroupId: 'b' }, { releaseGroupId: null }]))
      .toEqual([{ releaseGroupId: 'a' }, { releaseGroupId: 'b' }]);
    expect(lidarrActive({ state: 'downloading', progress: 10 })).toBe(true);
    expect(lidarrActive({ state: 'done', progress: null })).toBe(false);
    expect(lidarrActive(null)).toBe(false);
  });
});
