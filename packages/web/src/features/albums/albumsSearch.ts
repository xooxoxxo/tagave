/**
 * URL search params of /albums (spec BRW-1 + Track 4 Focus 2.0: filters are
 * URL-encoded so views are bookmarkable). Kept as a pure module so the router
 * and the page share one parser without a circular import. Multi-value filters
 * travel as arrays in the browser URL and as repeated parameters on the API.
 */
import {
  EXCLUDE_KEY_FOR,
  INCLUDE_KEY_FOR,
  MULTI_FILTER_KEYS,
  isExcludeFilterKey,
  type AlbumsQuery,
  type IncludeMultiFilterKey,
  type MultiFilterKey,
} from '@tagave/shared';

export type AlbumsSearch = AlbumsQuery;
export type FilterTriState = 'off' | 'include' | 'exclude';

export const ALBUMS_SORTS = ['artist', 'title', 'year', 'added_date', 'rating', 'listened'] as const;
const SINGLE_KEYS = ['q', 'artist', 'folder', 'root', 'decided', 'review', 'owned', 'liked', 'played'] as const;
const INT_KEYS: Record<string, [number, number]> = {
  min_bit_depth: [8, 64],
  min_sample_rate: [8000, 768000],
  year_from: [1900, 2100],
  year_to: [1900, 2100],
  min_plays: [0, 10000],
  max_plays: [0, 10000],
};
const MULTI_KEYS = MULTI_FILTER_KEYS;

function toArray(v: unknown): string[] {
  if (v === undefined || v === null || v === '') return [];
  if (Array.isArray(v)) return v.map(String).filter((s) => s !== '');
  // A router that stringifies arrays as JSON hands them back as a string.
  const s = String(v);
  if (s.startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(s);
      if (Array.isArray(parsed)) return parsed.map(String).filter((x) => x !== '');
    } catch {
      /* not JSON — treat as one value */
    }
  }
  return [s];
}

export function parseAlbumsSearch(raw: Record<string, unknown>): AlbumsSearch {
  const out: Record<string, unknown> = {};
  for (const k of SINGLE_KEYS) {
    const v = raw[k];
    if (typeof v === 'string' && v.trim()) out[k] = v.trim();
  }
  for (const [k, [min, max]] of Object.entries(INT_KEYS)) {
    const v = raw[k];
    if (v === undefined || v === null || v === '') continue;
    const n = Number(v);
    if (Number.isInteger(n) && n >= min && n <= max) out[k] = n;
  }
  for (const k of MULTI_KEYS) {
    const values = toArray(raw[k]);
    if (values.length === 0) continue;
    if (k === 'decade' || k === 'not_decade') {
      out[k] = values.map(Number).filter((n) => Number.isInteger(n) && n >= 1900 && n <= 2100);
    } else if (k === 'genre' || k === 'not_genre') {
      out[k] = values.filter((genre, i) => values.findIndex((v) => v.toLowerCase() === genre.toLowerCase()) === i);
    } else if (k === 'country' || k === 'not_country') {
      const upper = values.map((c) => c.trim().toUpperCase()).filter((c) => /^[A-Z]{2}$/.test(c));
      out[k] = [...new Set(upper)];
    } else {
      out[k] = [...new Set(values)];
    }
    if ((out[k] as unknown[]).length === 0) delete out[k];
  }
  const sort = raw['sort'];
  if (typeof sort === 'string' && (ALBUMS_SORTS as readonly string[]).includes(sort)) out['sort'] = sort;
  const view = raw['view'];
  if (view === 'list' || view === 'grid') out['view'] = view;
  if (raw['versions'] === 'preferred') out['versions'] = 'preferred';
  return out as AlbumsSearch;
}

/** Everything except presentation — what a saved view stores and what the API filters on. */
export function albumsQueryOf(search: AlbumsSearch): AlbumsQuery {
  return search;
}

export function activeFilterCount(search: AlbumsSearch): number {
  // root only narrows the folder filter; versions is a toolbar display toggle
  const { sort: _s, view: _v, root: _r, versions: _ver, ...rest } = search;
  return Object.values(rest).reduce<number>(
    (n, v) => n + (Array.isArray(v) ? v.length : v === undefined || v === '' ? 0 : 1),
    0,
  );
}

function sameValue(key: MultiFilterKey, a: string | number, b: string | number): boolean {
  if (key === 'genre' || key === 'not_genre') return String(a).toLowerCase() === String(b).toLowerCase();
  if (key === 'country' || key === 'not_country') return String(a).toUpperCase() === String(b).toUpperCase();
  return a === b;
}

/** Add or remove one value of a multi-select filter, returning the new value (or undefined when empty). */
export function toggleMulti<K extends MultiFilterKey>(
  search: AlbumsSearch,
  key: K,
  value: string | number,
): AlbumsSearch[K] | undefined {
  const current = (search[key] ?? []) as Array<string | number>;
  const next = current.some((v) => sameValue(key, v, value))
    ? current.filter((v) => !sameValue(key, v, value))
    : [...current, value];
  return (next.length ? next : undefined) as AlbumsSearch[K] | undefined;
}

export function isMultiActive(search: AlbumsSearch, key: MultiFilterKey, value: string | number): boolean {
  return ((search[key] ?? []) as Array<string | number>).some((v) => sameValue(key, v, value));
}

/** Current three-state status of a value within an include/exclude multi-filter dimension. */
export function multiTriState(search: AlbumsSearch, key: IncludeMultiFilterKey, value: string | number): FilterTriState {
  if (isMultiActive(search, key, value)) return 'include';
  if (isMultiActive(search, EXCLUDE_KEY_FOR[key], value)) return 'exclude';
  return 'off';
}

/** Compute a SearchPatch setting one value to include, exclude, or off (clearing the opposite polarity). */
export function setMultiTriState(
  search: AlbumsSearch,
  key: IncludeMultiFilterKey,
  value: string | number,
  nextState: FilterTriState,
): Partial<AlbumsSearch> {
  const notKey = EXCLUDE_KEY_FOR[key];
  const incCurrent = (search[key] ?? []) as Array<string | number>;
  const excCurrent = (search[notKey] ?? []) as Array<string | number>;

  const withoutInc = incCurrent.filter((v) => !sameValue(key, v, value));
  const withoutExc = excCurrent.filter((v) => !sameValue(notKey, v, value));

  const nextInc = nextState === 'include' ? [...withoutInc, value] : withoutInc;
  const nextExc = nextState === 'exclude' ? [...withoutExc, value] : withoutExc;

  return {
    [key]: nextInc.length ? nextInc : undefined,
    [notKey]: nextExc.length ? nextExc : undefined,
  } as Partial<AlbumsSearch>;
}

/** Cycle an active top-bar chip through Include -> Exclude -> Clear. */
export function cycleMultiChip(
  search: AlbumsSearch,
  key: MultiFilterKey,
  value: string | number,
): Partial<AlbumsSearch> {
  if (isExcludeFilterKey(key)) {
    return setMultiTriState(search, INCLUDE_KEY_FOR[key], value, 'off');
  }
  return setMultiTriState(search, key, value, 'exclude');
}

/** Query string for the API: repeated parameters for multi-value filters. */
export function apiSearchParams(query: AlbumsQuery, extra: Record<string, string | number> = {}): URLSearchParams {
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) {
    if (v === undefined || v === '' || k === 'view') continue;
    if (Array.isArray(v)) for (const item of v) params.append(k, String(item));
    else params.set(k, String(v));
  }
  for (const [k, v] of Object.entries(extra)) params.set(k, String(v));
  return params;
}

const CHIP_PREFIX: Record<string, string> = {
  artist: 'artist', folder: 'folder', state: 'state', decided: 'match', review: 'reviews',
  label: 'label', owned: 'collection', gap: 'attention', country: 'country',
};
const STATE_WORD: Record<string, string> = {
  matched: 'Matched', needs_review: 'Needs review', unidentified: 'Unidentified', pending: 'Pending', as_is: 'Kept as-is', ignored: 'Ignored',
};
const RESOLUTION_WORD: Record<string, string> = {
  hi_res: 'Hi-Res', dsd: 'DSD', cd: 'CD quality', lossy: 'Lossy',
};
const PLAYED_WORD: Record<string, string> = {
  unplayed: 'Unplayed', played: 'Played', played_90d: 'Played in 90d', stale_1y: 'Not played in 1y',
};
const GAP_WORD: Record<string, string> = {
  incomplete_album: 'Incomplete', duplicate: 'Duplicate', quality: 'Quality flags', none: 'No open issues',
};

function baseChipLabel(key: string, value: string | number): string {
  if (key === 'q') return `“${value}”`;
  if (key === 'liked') return 'Liked';
  if (key === 'versions') return 'Preferred editions';
  if (key === 'decade') return `${value}s`;
  if (key === 'format' || key === 'genre' || key === 'release_type') return String(value);
  if (key === 'resolution') return RESOLUTION_WORD[String(value)] ?? String(value);
  if (key === 'played') return PLAYED_WORD[String(value)] ?? String(value);
  if (key === 'year_from') return `From ${value}`;
  if (key === 'year_to') return `To ${value}`;
  if (key === 'min_bit_depth') return `>= ${value}-bit`;
  if (key === 'min_sample_rate') return `>= ${Math.round((Number(value) / 1000) * 10) / 10} kHz`;
  if (key === 'min_plays') return `>= ${value} plays`;
  if (key === 'max_plays') return `<= ${value} plays`;
  const shown = key === 'state'
    ? STATE_WORD[String(value)] ?? String(value)
    : key === 'gap'
      ? GAP_WORD[String(value)] ?? String(value)
      : String(value);
  return `${CHIP_PREFIX[key] ?? key}: ${shown}`;
}

/**
 * A filter chip's words. Negated filters (`not_*`) always read "Not <value>".
 */
export function chipText(key: string, value: string | number): string {
  if (isExcludeFilterKey(key)) {
    const baseKey = INCLUDE_KEY_FOR[key];
    if (baseKey === 'state') return `Not ${STATE_WORD[String(value)] ?? String(value)}`;
    if (baseKey === 'gap') return `Not ${GAP_WORD[String(value)] ?? String(value)}`;
    if (baseKey === 'label' || baseKey === 'country') return `Not ${value}`;
    return `Not ${baseChipLabel(baseKey, value)}`;
  }
  return baseChipLabel(key, value);
}

/**
 * Filters that are curation detail (match state, library issues, match
 * kind): offered only in Maintenance, and dropped from the list when
 * Maintenance is off so a filter set during upkeep does not linger.
 */
export const CURATION_FILTER_KEYS = ['state', 'not_state', 'gap', 'not_gap', 'decided'] as const;

export function hasCurationFilters(search: AlbumsSearch): boolean {
  return CURATION_FILTER_KEYS.some((k) => {
    const v = (search as Record<string, unknown>)[k];
    return Array.isArray(v) ? v.length > 0 : v !== undefined && v !== '';
  });
}

export function withoutCurationFilters<T extends AlbumsSearch>(search: T): T {
  const out: Record<string, unknown> = { ...search };
  for (const k of CURATION_FILTER_KEYS) delete out[k];
  return out as T;
}
