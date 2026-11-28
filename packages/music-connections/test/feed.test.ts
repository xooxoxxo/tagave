import { describe, it, expect } from "vitest";
import { encodeCursor, decodeCursor, CursorError, buildFeedPage, parseSince, CURSOR_ID_BIGINT } from "../src/index.js";

const row = (n: number, op: "upsert" | "delete" = "upsert") => ({
  id: `id${n}`, key: `k${n}`, op, changed_at: `2026-10-15T10:00:0${n}.000Z`, data: op === "delete" ? null : { n },
});

describe("cursor", () => {
  it("round-trips", () => {
    const c = { t: "2026-10-15T10:00:00.000Z", id: "abc" };
    expect(decodeCursor(encodeCursor(c))).toEqual(c);
  });
  it("rejects tampered or garbage cursors with CursorError", () => {
    expect(() => decodeCursor("not-base64-!!")).toThrow(CursorError);
    expect(() => decodeCursor(Buffer.from('{"t":1}').toString("base64url"))).toThrow(CursorError);
  });
  it("rejects hostile t/id values and oversized cursors", () => {
    const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
    const t = "2026-10-15T10:00:00.000Z";
    for (const bad of ["1", "2026", "2026-10-15 10:00:00", "2026-10-15T10:00:00+02:00"]) {
      expect(() => decodeCursor(enc({ t: bad, id: "a" }))).toThrow(CursorError);
    }
    for (const id of ["", "a'; drop table x;--", "a".repeat(201)]) {
      expect(() => decodeCursor(enc({ t, id }))).toThrow(CursorError);
    }
    expect(() => decodeCursor("A".repeat(600))).toThrow(CursorError);
  });
  it("round-trips microsecond timestamps", () => {
    const c = { t: "2026-10-15T10:00:00.123456Z", id: "abc" };
    expect(decodeCursor(encodeCursor(c))).toEqual(c);
  });
});

describe("buildFeedPage", () => {
  it("pages with more=true when limit+1 rows came back", () => {
    const p = buildFeedPage([row(1), row(2), row(3)], 2);
    expect(p.items.map((i) => i.key)).toEqual(["k1", "k2"]);
    expect(p.more).toBe(true);
    expect(decodeCursor(p.next)).toEqual({ t: row(2).changed_at, id: "id2" });
  });
  it("emits tombstones with data null", () => {
    const p = buildFeedPage([row(1, "delete")], 10);
    expect(p.items[0]).toEqual({ key: "k1", op: "delete", updated_at: row(1).changed_at, data: null });
    expect(p.more).toBe(false);
  });
  it("keeps the previous cursor when the page is empty", () => {
    const prev = encodeCursor({ t: "2026-10-15T09:00:00.000Z", id: "z" });
    expect(buildFeedPage([], 10, prev)).toEqual({ items: [], next: prev, more: false });
  });
});

describe("a feed that has not changed for a long time", () => {
  // 600 rows, all last changed 100 days ago: a re-read takes two pages.
  const rows = Array.from({ length: 600 }, (_, n) => ({
    id: String(n + 1), key: `k${n}`, op: "upsert" as const,
    changed_at: new Date(Date.parse("2026-07-08T00:00:00Z") + n).toISOString(), data: { n },
  }));
  const opts = { id: CURSOR_ID_BIGINT, now: Date.parse("2026-10-16T00:00:00Z") };
  const page = (since: string) => {
    const s = parseSince(since, opts);
    if (!s.ok) return { status: s.status };
    const after = s.after;
    const rest = after ? rows.filter((r) => r.changed_at > after.t || (r.changed_at === after.t && Number(r.id) > Number(after.id))) : rows;
    return { status: 200, ...buildFeedPage(rest.slice(0, 501), 500, since) };
  };

  it("serves page 2 of a re-read and the empty pull after it", () => {
    const p1 = page("");
    expect(p1.status).toBe(200);
    const p2 = page((p1 as { next: string }).next);
    expect(p2.status).toBe(200);
    const p3 = page((p2 as { next: string }).next);
    expect(p3).toMatchObject({ status: 200, items: [], more: false });
  });
});
