/**
 * Text search that ignores case and diacritics (QA 2026-10-26 Q-08: "bjork"
 * did not find "Björk", and "Björk" did not find a "bjork" tag). Both sides
 * go through `immutable_unaccent(lower(...))`, matching the GIN `gin_trgm_ops`
 * expression indexes added in migration 0100 so Postgres serves both substring
 * (`LIKE`) and trigram similarity (`%`) predicates with index scans.
 */
import { sql, type SQL } from 'drizzle-orm';

export function escapeLike(s: string): string {
  return s.replace(/[\\%_]/g, (c) => '\\' + c);
}

/** `%query%` with LIKE wildcards in the query taken literally. */
export function containsPattern(query: string): string {
  return '%' + escapeLike(query) + '%';
}

/** Indexed case- and diacritic-insensitive substring match (`immutable_unaccent(lower(col))`). */
export function textMatches(column: SQL, pattern: string): SQL {
  return sql`immutable_unaccent(lower(${column})) like immutable_unaccent(lower(${pattern}::text))`;
}

/** Indexed case- and diacritic-insensitive trigram similarity match (`%` operator). */
export function textSimilar(column: SQL, query: string): SQL {
  return sql`immutable_unaccent(lower(${column})) % immutable_unaccent(lower(${query}::text))`;
}

/** A query-side value folded the way `foldedColumn` folds a column. */
export function foldedValue(value: string): SQL {
  return sql`immutable_unaccent(lower(${value}::text))`;
}

export function foldedColumn(column: SQL): SQL {
  return sql`immutable_unaccent(lower(coalesce(${column}, '')))`;
}
