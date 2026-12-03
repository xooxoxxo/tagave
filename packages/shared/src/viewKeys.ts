/**
 * Album grid filter keys with no zod attached: the web app's router reads
 * them on every page, and importing them from views.ts pulled the zod
 * schemas (55 KB) into the app's first chunk.
 */

/** Include filters that accept several values at once (the rail renders them as three-state rows). */
export const INCLUDE_MULTI_FILTER_KEYS = [
  'state',
  'genre',
  'decade',
  'format',
  'label',
  'gap',
  'resolution',
  'release_type',
  'country',
] as const;
export type IncludeMultiFilterKey = typeof INCLUDE_MULTI_FILTER_KEYS[number];

/** Exclude (NOT / NOR) filters paired 1:1 with INCLUDE_MULTI_FILTER_KEYS. */
export const EXCLUDE_MULTI_FILTER_KEYS = [
  'not_state',
  'not_genre',
  'not_decade',
  'not_format',
  'not_label',
  'not_gap',
  'not_resolution',
  'not_release_type',
  'not_country',
] as const;
export type ExcludeMultiFilterKey = typeof EXCLUDE_MULTI_FILTER_KEYS[number];

/** Every filter key that accepts several values at once. */
export const MULTI_FILTER_KEYS = [
  ...INCLUDE_MULTI_FILTER_KEYS,
  ...EXCLUDE_MULTI_FILTER_KEYS,
] as const;
export type MultiFilterKey = typeof MULTI_FILTER_KEYS[number];

export const EXCLUDE_KEY_FOR: Record<IncludeMultiFilterKey, ExcludeMultiFilterKey> = {
  state: 'not_state',
  genre: 'not_genre',
  decade: 'not_decade',
  format: 'not_format',
  label: 'not_label',
  gap: 'not_gap',
  resolution: 'not_resolution',
  release_type: 'not_release_type',
  country: 'not_country',
};

export const INCLUDE_KEY_FOR: Record<ExcludeMultiFilterKey, IncludeMultiFilterKey> = {
  not_state: 'state',
  not_genre: 'genre',
  not_decade: 'decade',
  not_format: 'format',
  not_label: 'label',
  not_gap: 'gap',
  not_resolution: 'resolution',
  not_release_type: 'release_type',
  not_country: 'country',
};

export function isExcludeFilterKey(key: string): key is ExcludeMultiFilterKey {
  return (EXCLUDE_MULTI_FILTER_KEYS as readonly string[]).includes(key);
}
