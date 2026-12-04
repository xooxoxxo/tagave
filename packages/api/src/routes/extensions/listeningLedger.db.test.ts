/**
 * Quiet Personal Listening Ledger API (`GET /api/v1/me/listening/ledger`)
 * against Postgres:
 *   - STRICT multi-user privacy isolation across `player_plays`,
 *     `player_listens`, and `listens`
 *   - Window filtering (`month`, `year`, `all`, `YYYY`) + `libraryId` scoping
 *   - `firstTimeAlbums` and `rediscoveredAlbums` (>=90d gap before window)
 *   - `topAlbums`, `topArtists`, `topLabels` (joining `release_labels` + `labels`
 *     with catalog-number deduplication), `releaseYearHistogram`
 *   - Cursor-paginated, UTC date-grouped `timeline` without double-counting
 *     player-derived `listens`
 *   - Backward compatibility of `GET /api/v1/me/listening/history`
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';

describe.skipIf(!process.env.TEST_DATABASE_URL)('listening ledger API', () => {
  let app: FastifyInstance;
  let sql: any;

  const aliceId = randomUUID();
  const bobId = randomUUID();
  const carolId = randomUUID(); // one listen at 00:30 on 1 January 2026, Amsterdam time
  const daveId = randomUUID(); // one matched play and one the player server could not match (no library)
  const libA = randomUUID();
  const libB = randomUUID();

  // Artists
  const artistA = randomUUID();
  const artistB = randomUUID();
  const artistBob = randomUUID();

  // Labels
  const labelWarp = randomUUID();
  const labelNinja = randomUUID();
  const labelBob = randomUUID();

  // Release groups & releases & local albums
  const rg1 = randomUUID();
  const rel1 = randomUUID();
  const alb1 = randomUUID(); // 1998, Warp (two catalog numbers -> must not double count!), first-time in current month

  const rg2 = randomUUID();
  const rel2 = randomUUID();
  const alb2 = randomUUID(); // 2005, Ninja Tune, played >90d ago + current month -> rediscovered

  const rg3 = randomUUID();
  const rel3 = randomUUID();
  const alb3 = randomUUID(); // 1974, Warp, manual vinyl listen in current month + recent prior listen (<90d) -> neither first-time nor rediscovered

  const rgLibB = randomUUID();
  const relLibB = randomUUID();
  const albLibB = randomUUID(); // Library B album, heard in 2024

  const rgBob = randomUUID();
  const relBob = randomUUID();
  const albBob = randomUUID(); // Bob-only album

  const as = (user: string, role = 'listener') => ({ 'x-test-user': user, 'x-test-role': role });

  const now = new Date();
  const curYear = now.getUTCFullYear();
  const curMonth = now.getUTCMonth(); // 0-indexed
  const inCurMonth = (day: number, hour: number) =>
    new Date(Date.UTC(curYear, curMonth, Math.min(day, 28), hour, 0, 0)).toISOString();
  const daysBeforeCurMonthStart = (days: number) =>
    new Date(Date.UTC(curYear, curMonth, 1, 0, 0, 0) - days * 86_400_000).toISOString();

  beforeAll(async () => {
    const { initDb } = await import('../../db.js');
    const made = await initDb(process.env.TEST_DATABASE_URL!);
    sql = made.client;

    await sql`insert into users (id, email, password_hash) values
      (${aliceId}, ${`alice-${aliceId}@t.com`}, 'x'),
      (${bobId}, ${`bob-${bobId}@t.com`}, 'x'),
      (${carolId}, ${`carol-${carolId}@t.com`}, 'x'),
      (${daveId}, ${`dave-${daveId}@t.com`}, 'x')`;
    await sql`insert into libraries (id, owner_user_id, name, settings) values
      (${libA}, ${aliceId}, 'Main', '{}'::jsonb),
      (${libB}, ${aliceId}, 'Archive', '{}'::jsonb)`;

    await sql`insert into artists (id, name) values
      (${artistA}, 'Boards of Canada'),
      (${artistB}, 'Amon Tobin'),
      (${artistBob}, 'Bob Secret Artist')`;

    await sql`insert into labels (id, name, country) values
      (${labelWarp}, 'Warp Records', 'GB'),
      (${labelNinja}, 'Ninja Tune', 'GB'),
      (${labelBob}, 'Bob Private Label', 'US')`;

    await sql`insert into release_groups (id, mbid, title, first_release_date) values
      (${rg1}, ${randomUUID()}, 'Music Has the Right to Children', '1998-04-20'),
      (${rg2}, ${randomUUID()}, 'Permutation', '2005-06-01'),
      (${rg3}, ${randomUUID()}, 'Autobahn', '1974-11-01'),
      (${rgLibB}, ${randomUUID()}, 'Geogaddi', '2002-02-18'),
      (${rgBob}, ${randomUUID()}, 'Bob Private Album', '2019-05-10')`;

    await sql`insert into release_group_artists (release_group_id, artist_id, position, credited_name) values
      (${rg1}, ${artistA}, 0, 'Boards of Canada'),
      (${rg2}, ${artistB}, 0, 'Amon Tobin'),
      (${rg3}, ${artistA}, 0, 'Boards of Canada'),
      (${rgLibB}, ${artistA}, 0, 'Boards of Canada'),
      (${rgBob}, ${artistBob}, 0, 'Bob Secret Artist')`;

    await sql`insert into releases (id, release_group_id, mbid, title, date) values
      (${rel1}, ${rg1}, ${randomUUID()}, 'Music Has the Right to Children', '1998-04-20'),
      (${rel2}, ${rg2}, ${randomUUID()}, 'Permutation', '2005-06-01'),
      (${rel3}, ${rg3}, ${randomUUID()}, 'Autobahn', '1974-11-01'),
      (${relLibB}, ${rgLibB}, ${randomUUID()}, 'Geogaddi', '2002-02-18'),
      (${relBob}, ${rgBob}, ${randomUUID()}, 'Bob Private Album', '2019-05-10')`;

    // Two catalog numbers on rel1 for Warp Records -> must NOT double-count plays!
    await sql`insert into release_labels (release_id, label_id, catalog_number) values
      (${rel1}, ${labelWarp}, 'WARPCD55'),
      (${rel1}, ${labelWarp}, 'WARPLP55'),
      (${rel2}, ${labelNinja}, 'ZEN36'),
      (${rel3}, ${labelWarp}, 'WARP74'),
      (${relLibB}, ${labelWarp}, 'WARPCD101'),
      (${relBob}, ${labelBob}, 'BOB001')`;

    await sql`insert into local_albums (id, library_id, cluster_key, title_guess, artist_guess, year_guess, state, release_id, release_group_id) values
      (${alb1}, ${libA}, ${`ck-${alb1}`}, 'Music Has the Right to Children', 'Boards of Canada', 1998, 'matched', ${rel1}, ${rg1}),
      (${alb2}, ${libA}, ${`ck-${alb2}`}, 'Permutation', 'Amon Tobin', 2005, 'matched', ${rel2}, ${rg2}),
      (${alb3}, ${libA}, ${`ck-${alb3}`}, 'Autobahn', 'Boards of Canada', 1974, 'matched', ${rel3}, ${rg3}),
      (${albLibB}, ${libB}, ${`ck-${albLibB}`}, 'Geogaddi', 'Boards of Canada', 2002, 'matched', ${relLibB}, ${rgLibB}),
      (${albBob}, ${libA}, ${`ck-${albBob}`}, 'Bob Private Album', 'Bob Secret Artist', 2019, 'matched', ${relBob}, ${rgBob})`;

    // Cover image on alb1
    await sql`insert into images (library_id, entity_type, entity_id, local_album_id, kind, origin, license_note)
              values (${libA}, 'local_album', ${alb1}, ${alb1}, 'front', 'owner', 'test')`;

    // --- Alice's data ---
    // Current month:
    // 1) alb1: 2 heard plays (3 min + 4 min = 7 min) + 1 skipped (heard=false, ignored!) + derived player_listen + derived player listens row (must not double-count!)
    const alicePl1 = randomUUID();
    const aliceDerivedListen = randomUUID();
    await sql`insert into listens (id, library_id, user_id, release_group_id, release_id, listened_at, format, source)
              values (${aliceDerivedListen}, ${libA}, ${aliceId}, ${rg1}, ${rel1}, ${inCurMonth(2, 12)}, 'digital', 'player')`;
    await sql`insert into player_listens (id, user_id, library_id, local_album_id, release_id, release_group_id, started_at, ended_at, tracks_heard, tracks_total, listen_id)
              values (${alicePl1}, ${aliceId}, ${libA}, ${alb1}, ${rel1}, ${rg1}, ${inCurMonth(2, 11)}, ${inCurMonth(2, 12)}, 2, 3, ${aliceDerivedListen})`;
    await sql`insert into player_plays (user_id, library_id, dedupe_key, source, local_album_id, release_id, title, artist, album, duration_ms, played_ms, started_at, heard, scrobbles, player_listen_id) values
      (${aliceId}, ${libA}, 'a-1', 'web', ${alb1}, ${rel1}, 'Wildlife Analysis', 'Boards of Canada', 'Music Has the Right to Children', 180000, 180000, ${inCurMonth(2, 11)}, true, true, ${alicePl1}),
      (${aliceId}, ${libA}, 'a-2', 'web', ${alb1}, ${rel1}, 'Roygbiv', 'Boards of Canada', 'Music Has the Right to Children', 240000, 240000, ${inCurMonth(2, 12)}, true, true, ${alicePl1}),
      (${aliceId}, ${libA}, 'a-skip', 'web', ${alb1}, ${rel1}, 'Skipped Track', 'Boards of Canada', 'Music Has the Right to Children', 240000, 5000, ${inCurMonth(2, 13)}, false, false, null)`;

    // 2) alb2: 1 heard play in current month (5 min) + 1 heard play 120 days before current month -> rediscovered!
    await sql`insert into player_plays (user_id, library_id, dedupe_key, source, local_album_id, release_id, title, artist, album, duration_ms, played_ms, started_at, heard, scrobbles) values
      (${aliceId}, ${libA}, 'a-3', 'web', ${alb2}, ${rel2}, 'Like Regular Chickens', 'Amon Tobin', 'Permutation', 300000, 300000, ${inCurMonth(1, 18)}, true, true),
      (${aliceId}, ${libA}, 'a-old', 'web', ${alb2}, ${rel2}, 'Bridge', 'Amon Tobin', 'Permutation', 240000, 240000, ${daysBeforeCurMonthStart(120)}, true, true)`;

    // 3) alb3: manual vinyl listen in current month + recent play 15 days before current month (<90d -> neither first-time nor rediscovered)
    await sql`insert into listens (library_id, user_id, release_group_id, release_id, listened_at, format, source) values
      (${libA}, ${aliceId}, ${rg3}, ${rel3}, ${inCurMonth(1, 20)}, 'vinyl', 'manual')`;
    await sql`insert into player_plays (user_id, library_id, dedupe_key, source, local_album_id, release_id, title, artist, album, duration_ms, played_ms, started_at, heard, scrobbles) values
      (${aliceId}, ${libA}, 'a-recent', 'web', ${alb3}, ${rel3}, 'Autobahn', 'Boards of Canada', 'Autobahn', 120000, 120000, ${daysBeforeCurMonthStart(15)}, true, true)`;

    // 4) Library B play in 2024
    await sql`insert into player_plays (user_id, library_id, dedupe_key, source, local_album_id, release_id, title, artist, album, duration_ms, played_ms, started_at, heard, scrobbles) values
      (${aliceId}, ${libB}, 'a-2024', 'server', ${albLibB}, ${relLibB}, 'Music Is Math', 'Boards of Canada', 'Geogaddi', 360000, 360000, '2024-07-15T14:00:00.000Z', true, true)`;

    // --- Bob's data (MUST NEVER leak into Alice's ledger!) ---
    await sql`insert into player_plays (user_id, library_id, dedupe_key, source, local_album_id, release_id, title, artist, album, duration_ms, played_ms, started_at, heard, scrobbles) values
      (${bobId}, ${libA}, 'b-1', 'web', ${albBob}, ${relBob}, 'Bob Secret Track', 'Bob Secret Artist', 'Bob Private Album', 600000, 600000, ${inCurMonth(2, 15)}, true, true),
      (${bobId}, ${libA}, 'b-2021', 'web', ${albBob}, ${relBob}, 'Bob Old Track', 'Bob Secret Artist', 'Bob Private Album', 600000, 600000, '2021-03-01T10:00:00.000Z', true, true)`;
    await sql`insert into player_listens (user_id, library_id, local_album_id, release_id, release_group_id, started_at, ended_at, tracks_heard, tracks_total) values
      (${bobId}, ${libA}, ${albBob}, ${relBob}, ${rgBob}, ${inCurMonth(2, 14)}, ${inCurMonth(2, 15)}, 8, 8)`;
    await sql`insert into listens (library_id, user_id, release_group_id, release_id, listened_at, format, source) values
      (${libA}, ${bobId}, ${rgBob}, ${relBob}, ${inCurMonth(2, 16)}, 'cd', 'manual')`;

    // --- Carol: a record logged at 00:30 on 1 January 2026 in Amsterdam (23:30 UTC on 31 December) ---
    await sql`insert into listens (library_id, user_id, release_group_id, release_id, listened_at, format, source) values
      (${libA}, ${carolId}, ${rg3}, ${rel3}, '2025-12-31T23:30:00.000Z', 'vinyl', 'manual')`;

    // --- Dave: a matched play in libA and an unmatched server play (library_id null, no local album), both in 2023 ---
    await sql`insert into player_plays (user_id, library_id, dedupe_key, source, local_album_id, release_id, title, artist, album, duration_ms, played_ms, started_at, heard, scrobbles) values
      (${daveId}, ${libA}, 'd-1', 'web', ${alb2}, ${rel2}, 'Bridge', 'Amon Tobin', 'Permutation', 240000, 240000, '2023-05-01T10:00:00.000Z', true, true),
      (${daveId}, null, 'd-unmatched', 'server', null, null, 'Unmatched Song', 'Somebody', 'Elsewhere', 180000, 180000, '2023-05-02T10:00:00.000Z', true, true)`;

    const { errorHandler } = await import('../../middleware/errorHandler.js');
    const { createListeningLedgerRoutes } = await import('./listeningLedger.js');
    const { createPlayerListeningRoutes } = await import('./playerListening.js');
    app = Fastify({ logger: false });
    await errorHandler(app);
    app.addHook('preHandler', async (request) => {
      const id = request.headers['x-test-user'];
      request.user = typeof id === 'string' ? ({ id, email: `${id}@t.com`, role: request.headers['x-test-role'] } as any) : undefined;
    });
    await app.register(createListeningLedgerRoutes, { prefix: '/api/v1' });
    await app.register(createPlayerListeningRoutes, { prefix: '/api/v1' });
    await app.ready();
  });

  afterAll(async () => {
    app?.server.closeAllConnections();
    await app?.close();
    if (sql) {
      await sql`delete from libraries where id in (${libA}, ${libB})`;
      await sql`delete from releases where id in (${rel1}, ${rel2}, ${rel3}, ${relLibB}, ${relBob})`;
      await sql`delete from release_groups where id in (${rg1}, ${rg2}, ${rg3}, ${rgLibB}, ${rgBob})`;
      await sql`delete from labels where id in (${labelWarp}, ${labelNinja}, ${labelBob})`;
      await sql`delete from artists where id in (${artistA}, ${artistB}, ${artistBob})`;
      await sql`delete from listens where user_id = ${carolId}`;
      await sql`delete from player_plays where user_id = ${daveId}`;
      await sql`delete from users where id in (${aliceId}, ${bobId}, ${carolId}, ${daveId})`;
      await sql.end({ timeout: 5 });
    }
  });

  it('enforces strict per-user privacy isolation across player_plays, player_listens, and listens', async () => {
    const aliceRes = await app.inject({
      method: 'GET',
      url: '/api/v1/me/listening/ledger?window=all',
      headers: as(aliceId),
    });
    expect(aliceRes.statusCode).toBe(200);
    const alice = aliceRes.json();

    // Zero leakage of Bob's data anywhere in Alice's payload
    expect(JSON.stringify(alice)).not.toContain('Bob');
    expect(alice.availableYears).not.toContain(2021);
    expect(alice.topAlbums.map((a: { id: string }) => a.id)).not.toContain(albBob);
    expect(alice.topArtists.map((a: { id: string }) => a.id)).not.toContain(artistBob);
    expect(alice.topLabels.map((l: { id: string }) => l.id)).not.toContain(labelBob);

    // Bob sees ONLY Bob's data (and none of Alice's)
    const bobRes = await app.inject({
      method: 'GET',
      url: '/api/v1/me/listening/ledger?window=all',
      headers: as(bobId),
    });
    expect(bobRes.statusCode).toBe(200);
    const bob = bobRes.json();
    expect(JSON.stringify(bob)).not.toContain('Boards of Canada');
    expect(JSON.stringify(bob)).not.toContain('Warp Records');
    expect(bob.topAlbums.map((a: { id: string }) => a.id)).toEqual([albBob]);
    expect(bob.topLabels.map((l: { id: string }) => l.id)).toEqual([labelBob]);
    expect(bob.availableYears).toContain(2021);
  });

  it('computes summary, firstTimeAlbums, rediscoveredAlbums, topAlbums, topArtists, topLabels, and releaseYearHistogram for current month', async () => {
    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/me/listening/ledger?window=month&libraryId=${libA}`,
      headers: as(aliceId),
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();

    // Current month for Alice in libA:
    // - alb1: 2 heard plays (7 min), first-time! (skipped track ignored; player-derived listen NOT double-counted)
    // - alb2: 1 heard play (5 min), rediscovered (>90d gap)!
    // - alb3: 1 manual vinyl listen (0 min), heard 15d ago (<90d -> neither first-time nor rediscovered)
    expect(body.window).toBe('month');
    expect(body.libraryId).toBe(libA);
    expect(body.summary).toEqual({
      totalPlays: 4,
      totalMinutes: 12,
      uniqueAlbums: 3,
      uniqueArtists: 2,
      firstTimeAlbums: 1,
      rediscoveredAlbums: 1,
    });

    // Top albums
    expect(body.topAlbums).toHaveLength(3);
    expect(body.topAlbums[0]).toMatchObject({
      id: alb1,
      title: 'Music Has the Right to Children',
      artistCredit: 'Boards of Canada',
      year: 1998,
      coverUrl: `/api/v1/images/album/${alb1}`,
      plays: 2,
      minutes: 7,
    });
    expect(body.topAlbums[1]).toMatchObject({
      id: alb2,
      plays: 1,
      minutes: 5,
      coverUrl: null,
    });

    // Top artists
    expect(body.topArtists).toEqual([
      { id: artistA, name: 'Boards of Canada', plays: 3, minutes: 7 },
      { id: artistB, name: 'Amon Tobin', plays: 1, minutes: 5 },
    ]);

    // Top labels (Warp has 2 catalog numbers on rel1 -> still 3 plays total: 2 on alb1 + 1 manual on alb3!)
    expect(body.topLabels).toEqual([
      { id: labelWarp, name: 'Warp Records', plays: 3, minutes: 7 },
      { id: labelNinja, name: 'Ninja Tune', plays: 1, minutes: 5 },
    ]);

    // Release year histogram ordered ascending
    expect(body.releaseYearHistogram).toEqual([
      { year: 1974, count: 1 },
      { year: 1998, count: 2 },
      { year: 2005, count: 1 },
    ]);
  });

  it('filters by specific YYYY window and libraryId', async () => {
    const res2024 = await app.inject({
      method: 'GET',
      url: '/api/v1/me/listening/ledger?window=2024',
      headers: as(aliceId),
    });
    expect(res2024.statusCode).toBe(200);
    const body = res2024.json();
    expect(body.summary).toMatchObject({
      totalPlays: 1,
      totalMinutes: 6,
      uniqueAlbums: 1,
      uniqueArtists: 1,
      firstTimeAlbums: 1,
      rediscoveredAlbums: 0,
    });
    expect(body.topAlbums[0]).toMatchObject({ id: albLibB, title: 'Geogaddi', year: 2002, plays: 1, minutes: 6 });
    expect(body.topLabels).toEqual([{ id: labelWarp, name: 'Warp Records', plays: 1, minutes: 6 }]);

    // Scoping 2024 to libA returns empty (Geogaddi is in libB)
    const emptyLibA = await app.inject({
      method: 'GET',
      url: `/api/v1/me/listening/ledger?window=2024&libraryId=${libA}`,
      headers: as(aliceId),
    });
    expect(emptyLibA.statusCode).toBe(200);
    expect(emptyLibA.json().summary.totalPlays).toBe(0);
    expect(emptyLibA.json().timeline).toEqual([]);
  });

  it('paginates date-grouped timeline cleanly with cursors and validates errors', async () => {
    const page1Res = await app.inject({
      method: 'GET',
      url: `/api/v1/me/listening/ledger?window=month&libraryId=${libA}&limit=2`,
      headers: as(aliceId),
    });
    expect(page1Res.statusCode).toBe(200);
    const page1 = page1Res.json();
    const items1 = page1.timeline.flatMap((d: { items: Array<{ id: string }> }) => d.items);
    expect(items1).toHaveLength(2);
    expect(page1.nextCursor).toBeTruthy();

    const page2Res = await app.inject({
      method: 'GET',
      url: `/api/v1/me/listening/ledger?window=month&libraryId=${libA}&limit=2&cursor=${encodeURIComponent(page1.nextCursor)}`,
      headers: as(aliceId),
    });
    expect(page2Res.statusCode).toBe(200);
    const page2 = page2Res.json();
    const items2 = page2.timeline.flatMap((d: { items: Array<{ id: string; kind: string }> }) => d.items);
    expect(items2).toHaveLength(2);
    expect(page2.nextCursor).toBeNull();
    // No duplicate IDs across pages, and manual vinyl listen is included
    const allIds = [...items1, ...items2].map((i: { id: string }) => i.id);
    expect(new Set(allIds).size).toBe(4);
    expect([...items1, ...items2].some((i: { kind: string }) => i.kind === 'manual_listen')).toBe(true);

    // Validation & auth checks
    expect((await app.inject({ method: 'GET', url: '/api/v1/me/listening/ledger' })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/api/v1/me/listening/ledger?window=week', headers: as(aliceId) })).statusCode).toBe(400);
    expect((await app.inject({ method: 'GET', url: '/api/v1/me/listening/ledger?cursor=bad-cursor', headers: as(aliceId) })).statusCode).toBe(400);
    expect((await app.inject({ method: 'GET', url: `/api/v1/me/listening/ledger?libraryId=${randomUUID()}`, headers: as(aliceId) })).statusCode).toBe(404);
    // Accessible as `self` even for viewer role
    expect((await app.inject({ method: 'GET', url: '/api/v1/me/listening/ledger', headers: as(aliceId, 'viewer') })).statusCode).toBe(200);
  });

  it('follows the requested time zone for the window, the years and the timeline days', async () => {
    const get = async (q: string) => {
      const res = await app.inject({ method: 'GET', url: `/api/v1/me/listening/ledger?${q}`, headers: as(carolId) });
      expect(res.statusCode).toBe(200);
      return res.json();
    };
    // Amsterdam: 00:30 on 1 January belongs to the new year
    const ams2026 = await get('window=2026&tz=Europe/Amsterdam');
    expect(ams2026.tz).toBe('Europe/Amsterdam');
    expect(ams2026.summary.totalPlays).toBe(1);
    expect(ams2026.timeline.map((d: { date: string }) => d.date)).toEqual(['2026-01-01']);
    expect((await get('window=2025&tz=Europe/Amsterdam')).summary.totalPlays).toBe(0);
    expect((await get('window=all&tz=Europe/Amsterdam')).availableYears).toEqual([2026]);
    // no tz: UTC, as before (31 December 2025)
    const utc2025 = await get('window=2025');
    expect(utc2025.tz).toBe('UTC');
    expect(utc2025.summary.totalPlays).toBe(1);
    expect(utc2025.timeline.map((d: { date: string }) => d.date)).toEqual(['2025-12-31']);
    expect((await get('window=2026')).summary.totalPlays).toBe(0);
    // an unknown zone is refused
    expect((await app.inject({ method: 'GET', url: '/api/v1/me/listening/ledger?tz=Mars/Olympus', headers: as(carolId) })).statusCode).toBe(400);
  });

  it('keeps the person\'s unmatched player-server plays (no library) in every library\'s ledger', async () => {
    const get = async (q: string) => {
      const res = await app.inject({ method: 'GET', url: `/api/v1/me/listening/ledger?${q}`, headers: as(daveId) });
      expect(res.statusCode).toBe(200);
      return res.json();
    };
    for (const scoped of [await get(`window=2023&libraryId=${libA}`), await get('window=2023')]) {
      expect(scoped.summary.totalPlays).toBe(2);
      expect(scoped.summary.totalMinutes).toBe(7);
      const titles = scoped.timeline.flatMap((d: { items: Array<{ title: string }> }) => d.items.map((i) => i.title));
      expect(titles).toEqual(['Unmatched Song', 'Bridge']);
      // tops count what they can name: the matched album only
      expect(scoped.topAlbums.map((a: { id: string }) => a.id)).toEqual([alb2]);
    }
    expect((await get(`window=all&libraryId=${libA}`)).availableYears).toEqual([2023]);
    // another library still holds only its own matched plays, plus the unmatched one
    const libBView = await get(`window=2023&libraryId=${libB}`);
    expect(libBView.summary.totalPlays).toBe(1);
    expect(libBView.timeline.flatMap((d: { items: Array<{ title: string }> }) => d.items.map((i) => i.title))).toEqual(['Unmatched Song']);
  });

  it('keeps legacy GET /api/v1/me/listening/history intact for backward compatibility', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/me/listening/history',
      headers: as(aliceId),
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(Array.isArray(body.plays)).toBe(true);
    expect(Array.isArray(body.listens)).toBe(true);
    expect(body.plays.length).toBeGreaterThan(0);
    expect(body.listens.length).toBe(1);
  });
});
