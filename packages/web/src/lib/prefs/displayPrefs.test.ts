import { describe, expect, it } from 'vitest';
import { DEFAULT_DISPLAY_PREFS, parseDisplayPrefs } from './displayPrefs';
import { DEFAULT_ALBUM_WIDGETS } from './albumWidgets';

describe('display preferences', () => {
  it('defaults to expanded sidebar with floating search bar on', () => {
    expect(DEFAULT_DISPLAY_PREFS).toEqual({
      sidebarMode: 'expanded',
      showSearchBar: true,
      shortAlbumArt: true,
      shortAlbumWaves: false,
      albumWidgets: DEFAULT_ALBUM_WIDGETS,
      showAlbumLinerNotes: true,
      artistLayout: 'name',
      adaptiveColour: true,
      homeVaultShelf: true,
      eqGlow: false,
      pocketIndex: 'auto',
    });
    expect(parseDisplayPrefs(null)).toEqual(DEFAULT_DISPLAY_PREFS);
  });

  it('keeps valid stored values', () => {
    expect(parseDisplayPrefs(JSON.stringify({
      sidebarMode: 'rail',
      showSearchBar: false,
      shortAlbumArt: false,
      shortAlbumWaves: true,
      showAlbumLinerNotes: false,
      artistLayout: 'albums',
      adaptiveColour: false,
      homeVaultShelf: false,
      eqGlow: true,
      pocketIndex: 'on',
    }))).toEqual({
      sidebarMode: 'rail',
      showSearchBar: false,
      shortAlbumArt: false,
      shortAlbumWaves: true,
      albumWidgets: DEFAULT_ALBUM_WIDGETS,
      showAlbumLinerNotes: false,
      artistLayout: 'albums',
      adaptiveColour: false,
      homeVaultShelf: false,
      eqGlow: true,
      pocketIndex: 'on',
    });
  });

  it('the pocket index setting is auto until chosen; an unknown value reads as auto', () => {
    expect(parseDisplayPrefs('{}').pocketIndex).toBe('auto');
    expect(parseDisplayPrefs(JSON.stringify({ pocketIndex: 'maybe' })).pocketIndex).toBe('auto');
    expect(parseDisplayPrefs(JSON.stringify({ pocketIndex: 'off' })).pocketIndex).toBe('off');
  });

  it('migrates legacy sidebarAutoHide / sidebarPinned and string modes safely', () => {
    expect(parseDisplayPrefs(JSON.stringify({ sidebarAutoHide: true }))).toMatchObject({ sidebarMode: 'rail' });
    expect(parseDisplayPrefs(JSON.stringify({ sidebarAutoHide: true, sidebarPinned: false }))).toMatchObject({ sidebarMode: 'rail' });
    expect(parseDisplayPrefs(JSON.stringify({ sidebarAutoHide: true, sidebarPinned: true }))).toMatchObject({ sidebarMode: 'expanded' });
    expect(parseDisplayPrefs(JSON.stringify({ sidebarAutoHide: false }))).toMatchObject({ sidebarMode: 'expanded' });
    expect(parseDisplayPrefs(JSON.stringify({ sidebarMode: 'auto-hide' }))).toMatchObject({ sidebarMode: 'rail' });
    expect(parseDisplayPrefs(JSON.stringify({ sidebarMode: 'always' }))).toMatchObject({ sidebarMode: 'expanded' });
  });

  it('drops retired searchPlacement and showWordmark prefs gracefully', () => {
    const p = parseDisplayPrefs(JSON.stringify({ searchPlacement: 'beside', showWordmark: false, shortAlbumArt: false }));
    expect(p).toEqual({ ...DEFAULT_DISPLAY_PREFS, shortAlbumArt: false });
    expect('searchPlacement' in p).toBe(false);
    expect('showWordmark' in p).toBe(false);
  });

  it('keeps valid widget placements and fills in missing widgets', () => {
    expect(parseDisplayPrefs('{"albumWidgets":{"ownership":"above","genre":"hidden","year":"invalid"}}').albumWidgets)
      .toEqual({ genre: 'hidden', year: 'above', tracks: 'below', duration: 'below', format: 'below', ownership: 'above' });
  });

  it('a browser that stored prefs before adaptive colour existed gets it on, and the glow off', () => {
    const p = parseDisplayPrefs(JSON.stringify({ searchPlacement: 'beside' }));
    expect(p.adaptiveColour).toBe(true);
    expect(p.homeVaultShelf).toBe(true);
    expect(p.showAlbumLinerNotes).toBe(true);
    expect(p.eqGlow).toBe(false);
    expect(p.showSearchBar).toBe(true);
  });

  it('falls back per field on junk', () => {
    expect(parseDisplayPrefs(JSON.stringify({
      sidebarMode: 'floating',
      showSearchBar: 'no',
      sidebarAutoHide: 'yes',
      sidebarPinned: 1,
      artistLayout: 'grid',
      adaptiveColour: 'yes',
      homeVaultShelf: 'off',
      showAlbumLinerNotes: 'off',
      eqGlow: 1,
    }))).toEqual(DEFAULT_DISPLAY_PREFS);
    expect(parseDisplayPrefs('{not json')).toEqual(DEFAULT_DISPLAY_PREFS);
    expect(parseDisplayPrefs('7')).toEqual(DEFAULT_DISPLAY_PREFS);
  });
});
