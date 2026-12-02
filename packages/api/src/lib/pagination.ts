/**
 * Clamp limit/offset query parameters safely so negative or NaN values
 * never reach PostgreSQL LIMIT/OFFSET clauses (PG 2201W / 2201X -> 500) (B-29).
 */
export function parsePagination(
  query: { limit?: string | undefined; offset?: string | undefined },
  opts: { defaultLimit: number; maxLimit: number },
): { limit: number; offset: number } {
  const parsedLimit = Number.parseInt(query.limit ?? '', 10);
  const limit = Math.max(
    1,
    Math.min(Number.isFinite(parsedLimit) ? parsedLimit : opts.defaultLimit, opts.maxLimit),
  );
  const parsedOffset = Number.parseInt(query.offset ?? '', 10);
  const offset = Math.max(0, Number.isFinite(parsedOffset) ? parsedOffset : 0);
  return { limit, offset };
}
