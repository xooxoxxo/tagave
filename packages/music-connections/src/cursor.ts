import { MAX_CURSOR_ID_LENGTH, MAX_CURSOR_LENGTH, MAX_FEED_LIMIT } from "./limits.js";

export class CursorError extends Error {}
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$/;
const ID = new RegExp(`^[A-Za-z0-9._:-]{1,${MAX_CURSOR_ID_LENGTH}}$`);

export type Cursor = { t: string; id: string };

export function encodeCursor(c: Cursor): string {
  return Buffer.from(JSON.stringify(c)).toString("base64url");
}
export function decodeCursor(s: string): Cursor {
  if (typeof s !== "string" || s.length > MAX_CURSOR_LENGTH) throw new CursorError("invalid cursor");
  try {
    const v = JSON.parse(Buffer.from(s, "base64url").toString("utf8"));
    if (
      typeof v?.t !== "string" || !ISO_UTC.test(v.t) || Number.isNaN(Date.parse(v.t)) ||
      typeof v?.id !== "string" || !ID.test(v.id)
    ) throw new Error();
    return { t: v.t, id: v.id };
  } catch {
    throw new CursorError("invalid cursor");
  }
}

/** A provider's change-log id shapes, for parseSince's `id` option. */
export const CURSOR_ID_BIGINT = /^\d{1,18}$/;
export const CURSOR_ID_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type SinceCheck = { ok: true; after: Cursor | null } | { ok: false; status: 400 | 410 };

export type SinceOptions = {
  /** The provider's change-log id shape, for example CURSOR_ID_BIGINT. */
  id: RegExp;
  /**
   * The newest `changed_at` of any tombstone the provider has purged for this
   * person and feed, as milliseconds since the epoch or an ISO 8601 UTC
   * string (a string keeps microseconds). A cursor at or before it is 410.
   * Leave it out when nothing has been purged.
   */
  purgedThrough?: number | string;
  /** @deprecated Ignored since 0.3.0. A cursor is no longer judged by its age; see `purgedThrough`. */
  now?: number;
  /** @deprecated Ignored since 0.3.0. A cursor is no longer judged by its age; see `purgedThrough`. */
  tombstoneDays?: number;
};

/** An ISO UTC time with its fraction padded to six digits, so two of them compare as strings. */
function timeKey(iso: string): string {
  const m = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,6}))?Z$/.exec(iso);
  if (!m) throw new TypeError("purgedThrough must be an ISO 8601 UTC time or epoch milliseconds");
  return `${m[1]}.${(m[2] ?? "").padEnd(6, "0")}`;
}
function purgeKey(p: number | string): string {
  if (typeof p === "number") {
    if (!Number.isFinite(p)) throw new TypeError("purgedThrough must be a finite number");
    return timeKey(new Date(p).toISOString());
  }
  if (Number.isNaN(Date.parse(p))) throw new TypeError("purgedThrough must be a real time");
  return timeKey(p);
}

/**
 * A feed request's `since`: absent or empty (a full snapshot), malformed
 * (400), or at or before the provider's purge point (410). Beyond
 * decodeCursor, the timestamp must be a real calendar time (JS rolls 02-31
 * over to 03-03) and the id must match the provider's log id shape (`id`),
 * so nothing a client made up reaches SQL.
 *
 * A cursor's age alone never makes it 410: a feed that has not changed in a
 * long time still hands out an old cursor, and that cursor has missed
 * nothing. Only a cursor at or before `purgedThrough` may have missed a
 * delete, so only that one is 410.
 */
export function parseSince(since: unknown, opts: SinceOptions): SinceCheck {
  if (since === undefined || since === "") return { ok: true, after: null };
  if (typeof since !== "string") return { ok: false, status: 400 };
  let c: Cursor;
  try {
    c = decodeCursor(since);
  } catch (e) {
    if (e instanceof CursorError) return { ok: false, status: 400 };
    throw e;
  }
  const ms = Date.parse(c.t);
  if (new Date(ms).toISOString().slice(0, 19) !== c.t.slice(0, 19) || !opts.id.test(c.id)) return { ok: false, status: 400 };
  if (opts.purgedThrough !== undefined && timeKey(c.t) <= purgeKey(opts.purgedThrough)) return { ok: false, status: 410 };
  return { ok: true, after: c };
}

/** A feed request's `limit`: an integer clamped to 1..MAX_FEED_LIMIT; absent or not a number is MAX_FEED_LIMIT. */
export function feedLimit(raw: unknown): number {
  const n = Math.trunc(Number(raw ?? MAX_FEED_LIMIT));
  return Number.isFinite(n) ? Math.min(Math.max(n, 1), MAX_FEED_LIMIT) : MAX_FEED_LIMIT;
}
