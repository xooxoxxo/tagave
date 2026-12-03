import { describe, expect, it } from 'vitest';
import {
  activeFilterCount,
  chipText,
  cycleMultiChip,
  hasCurationFilters,
  multiTriState,
  parseAlbumsSearch,
  setMultiTriState,
  withoutCurationFilters,
  type AlbumsSearch,
} from './albumsSearch';

describe('Focus 2.0 albumsSearch helpers', () => {
  it('parses Focus 2.0 include, exclude, integer, and played query params', () => {
    const parsed = parseAlbumsSearch({
      resolution: ['hi_res', 'dsd'],
      not_release_type: 'Compilation',
      country: ['jp', 'JP', 'invalid'],
      not_country: 'us',
      year_from: '1970',
      year_to: '1979',
      min_bit_depth: '24',
      min_sample_rate: '96000',
      played: 'unplayed',
      min_plays: '0',
      max_plays: '2',
      not_decade: ['1980', '9999'],
      not_genre: ['Holiday', 'holiday'],
    });

    expect(parsed).toEqual({
      resolution: ['hi_res', 'dsd'],
      not_release_type: ['Compilation'],
      country: ['JP'],
      not_country: ['US'],
      year_from: 1970,
      year_to: 1979,
      min_bit_depth: 24,
      min_sample_rate: 96000,
      played: 'unplayed',
      min_plays: 0,
      max_plays: 2,
      not_decade: [1980],
      not_genre: ['Holiday'],
    });
    expect(activeFilterCount(parsed)).toBe(14);
  });

  it('transitions multi-select values cleanly across off -> include -> exclude -> off', () => {
    let search: AlbumsSearch = {};
    expect(multiTriState(search, 'genre', 'Jazz')).toBe('off');

    search = { ...search, ...setMultiTriState(search, 'genre', 'Jazz', 'include') };
    expect(search.genre).toEqual(['Jazz']);
    expect(search.not_genre).toBeUndefined();
    expect(multiTriState(search, 'genre', 'jazz')).toBe('include');

    // Flipping top chip moves from include to exclude
    search = { ...search, ...cycleMultiChip(search, 'genre', 'Jazz') };
    expect(search.genre).toBeUndefined();
    expect(search.not_genre).toEqual(['Jazz']);
    expect(multiTriState(search, 'genre', 'Jazz')).toBe('exclude');

    // Clicking excluded chip clears it completely
    search = { ...search, ...cycleMultiChip(search, 'not_genre', 'Jazz') };
    expect(search.genre).toBeUndefined();
    expect(search.not_genre).toBeUndefined();
    expect(multiTriState(search, 'genre', 'Jazz')).toBe('off');
  });

  it('formats Focus 2.0 and Not exclusion chip labels without em dashes', () => {
    expect(chipText('resolution', 'hi_res')).toBe('Hi-Res');
    expect(chipText('not_release_type', 'Compilation')).toBe('Not Compilation');
    expect(chipText('not_decade', 1980)).toBe('Not 1980s');
    expect(chipText('not_genre', 'Holiday')).toBe('Not Holiday');
    expect(chipText('not_country', 'US')).toBe('Not US');
    expect(chipText('played', 'stale_1y')).toBe('Not played in 1y');
    expect(chipText('year_from', 1970)).toBe('From 1970');
    expect(chipText('year_to', 1979)).toBe('To 1979');
    expect(chipText('min_bit_depth', 24)).toBe('>= 24-bit');
    expect(chipText('min_sample_rate', 96000)).toBe('>= 96 kHz');
  });

  it('treats negated curation filters (not_state, not_gap) as curation filters', () => {
    const s: AlbumsSearch = { not_state: ['ignored'], not_gap: ['duplicate'], resolution: ['hi_res'] };
    expect(hasCurationFilters(s)).toBe(true);
    expect(withoutCurationFilters(s)).toEqual({ resolution: ['hi_res'] });
  });

  it('parses versions=preferred without inflating filter count while keeping it in URL query', () => {
    const parsed = parseAlbumsSearch({ versions: 'preferred' });
    expect(parsed).toEqual({ versions: 'preferred' });
    expect(activeFilterCount(parsed)).toBe(0);
    expect(parseAlbumsSearch({ versions: 'all' })).toEqual({});
    expect(chipText('versions', 'preferred')).toBe('Preferred editions');
  });
});
