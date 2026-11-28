/**
 * Migration 0099 on an install upgraded with an old change log: before it,
 * mc.purge removed every tombstone older than 90 days and recorded nothing,
 * so the backfill marks every feed at 90 days ago (empty feeds too) and moves
 * every row at or before then forward, in order. A cursor from before the
 * mark is 410; a fresh snapshot pages to the end; a second run changes nothing.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { readFacetChanges } from '@tagave/db';
import { createScratchDb, migrateAll, migrateUpTo } from '../testkit/authApp.js';
import { cursorPurged } from './mcFeeds.js';

const adminUrl = process.env.TEST_DATABASE_URL;
const DAY = 86_400_000;

describe.skipIf(!adminUrl)('0099 facet purge marks: the upgrade backfill (integration)', () => {
  let admin: postgres.Sql;
  let db: { url: string; name: string };
  let sql: postgres.Sql;
  const robin = randomUUID();
  const home = randomUUID();
  const empty = randomUUID();
  const ago = (days: number) => new Date(Date.now() - days * DAY).toISOString();

  const log = async () =>
    sql<Array<{ id: string; key: string; t: string }>>`
      select id::text as id, key, to_char(changed_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as t
        from facet_changes order by changed_at, id`;
  const marks = async () =>
    sql<Array<{ facet: string; library_id: string; user_id: string | null; t: string }>>`
      select facet, library_id::text as library_id, user_id::text as user_id,
             to_char(purged_through at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as t
        from facet_purge_marks order by library_id, facet`;

  beforeAll(async () => {
    admin = postgres(adminUrl!, { max: 1, onnotice: () => undefined });
    db = await createScratchDb(adminUrl!, admin);
    await migrateUpTo(db.url, '0099');
    sql = postgres(db.url, { max: 2, onnotice: () => undefined });
    await sql`insert into users (id, email) values (${robin}, 'robin@example.com')`;
    await sql`insert into libraries (id, owner_user_id, name) values (${home}, ${robin}, 'Home'), (${empty}, ${robin}, 'Empty')`;
    const put = (facet: string, key: string, op: string, user: string | null, days: number) =>
      sql`insert into facet_changes (facet, key, op, user_id, library_id, changed_at)
          values (${facet}, ${key}, ${op}, ${user}, ${home}, now() - make_interval(days => ${days}))`;
    // what the old purge left: a 100-day-old tombstone and upsert, and a recent row
    await put('album.rating@1', 'old-tombstone', 'delete', robin, 100);
    await put('album.rating@1', 'old-upsert', 'upsert', robin, 100);
    await put('album.rating@1', 'recent', 'upsert', robin, 1);
    await put('album.collection@1', 'old-collection', 'upsert', null, 100);
    await migrateAll(db.url);
  });

  afterAll(async () => {
    await sql?.end({ timeout: 2 });
    if (db) await admin.unsafe(`drop database if exists ${db.name} with (force)`).catch(() => undefined);
    await admin?.end({ timeout: 2 });
  });

  it('marks every feed at 90 days ago, empty ones and the empty library included', async () => {
    const all = await marks();
    expect(all.map((m) => `${m.library_id === home ? 'home' : 'empty'} ${m.facet} ${m.user_id ? 'robin' : 'library'}`).sort()).toEqual([
      'empty album.collection@1 library', 'empty album.identity@1 library', 'empty album.listens@1 robin', 'empty album.rating@1 robin',
      'home album.collection@1 library', 'home album.identity@1 library', 'home album.listens@1 robin', 'home album.rating@1 robin',
    ]);
    for (const m of all) {
      expect(Math.abs(Date.parse(m.t) - (Date.now() - 90 * DAY))).toBeLessThan(10 * 60_000);
    }
  });

  it('moves every row at or before the mark past it, in its old order', async () => {
    const [mark] = (await marks()).filter((m) => m.library_id === home && m.facet === 'album.rating@1');
    const rows = await log();
    for (const r of rows) expect(r.t > mark!.t).toBe(true);
    // the recent row was never behind the mark, so the moved ones now follow it
    expect(rows.map((r) => r.key)).toEqual(['recent', 'old-tombstone', 'old-upsert', 'old-collection']);
  });

  it('a cursor from 120 days ago is 410, on a feed with rows and on an empty one', async () => {
    const old = { t: ago(120), id: '1' };
    expect(await cursorPurged(sql, 'ratings', { userId: robin, libraryId: home }, old)).toBe(true);
    expect(await cursorPurged(sql, 'collection', { userId: robin, libraryId: empty }, old)).toBe(true);
    expect(await cursorPurged(sql, 'collection', { userId: robin, libraryId: empty }, { t: ago(89), id: '1' })).toBe(false);
  });

  it('a fresh snapshot pages to the end without a 410', async () => {
    const scope = { userId: robin, libraryId: home };
    const seen: string[] = [];
    let after: { t: string; id: string } | null = null;
    for (;;) {
      const page: Awaited<ReturnType<typeof readFacetChanges>> = await readFacetChanges(sql, 'album.rating@1', { libraryId: home, userId: robin }, after, 1);
      if (page.length === 0) break;
      seen.push(page[0]!.key);
      after = { t: page[0]!.changed_at, id: page[0]!.id };
      expect(await cursorPurged(sql, 'ratings', scope, after)).toBe(false);
    }
    expect(seen).toEqual(['recent', 'old-tombstone', 'old-upsert']);
  });

  it('a second run changes nothing', async () => {
    const [rowsBefore, marksBefore] = [await log(), await marks()];
    const [res] = await sql<Array<{ moved: number }>>`select facet_purge_marks_backfill() as moved`;
    expect(res!.moved).toBe(0);
    expect(await log()).toEqual(rowsBefore);
    expect(await marks()).toEqual(marksBefore);
  });
});
