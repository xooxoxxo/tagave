/**
 * Filter rail summary freshness + Focus 2.0 live-vs-summary parity tests (db).
 *
 * Verifies:
 *  1. summaryFresh respects computed_at, dirty_at, and SUMMARY_MAX_AGE_MS.
 *  2. summaryFilterCounts() and the live /albums/facets handler return identical
 *     counts across NOT negation, Hi-Res/DSD/CD/Lossy resolutions, bit-depth /
 *     sample-rate, release types (incl. Bootleg), country (NULL-safe), year range
 *     & yearBounds, and per-user played / min_plays / max_plays (listens + player_listens).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import { and } from 'drizzle-orm';
import { localAlbums, makeDb } from '@tagave/db';
import {
  SUMMARY_MAX_AGE_MS,
  summaryEligible,
  summaryFilterCounts,
  summaryFresh,
} from './filterCounts.js';
import { albumQueryParts, bustFilterCountsCache, createAlbumsBrowseRoutes } from '../routes/music/albumsBrowse.js';
import { errorHandler } from '../middleware/errorHandler.js';
import { closeDb, initDb } from '../db.js';

describe.skipIf(!process.env.TEST_DATABASE_URL)('summaryFresh (db)', () => {
  let db: any;
  let client: any;
  const userId = randomUUID();
  const libraryId = randomUUID();
  const state = (computed: Date | null, dirty: Date | null) => client`
    insert into filter_rail_state (library_id, computed_at, dirty_at)
    values (${libraryId}, ${computed?.toISOString() ?? null}::timestamptz, ${dirty?.toISOString() ?? null}::timestamptz)
    on conflict (library_id) do update set computed_at = excluded.computed_at, dirty_at = excluded.dirty_at`;

  beforeAll(async () => {
    const made = await makeDb(process.env.TEST_DATABASE_URL!);
    db = made.db;
    client = made.client;
    await client`insert into users (id, email, password_hash) values (${userId}, ${`fc-${userId}@test.com`}, 'x')`;
    await client`insert into libraries (id, name, owner_user_id) values (${libraryId}, 'Filter counts', ${userId})`;
  });

  afterAll(async () => {
    await client`delete from libraries where id = ${libraryId}`;
    await client`delete from users where id = ${userId}`;
    await client.end({ timeout: 5 });
  });

  it('serves a recent build that no bulk action has marked dirty since', async () => {
    const now = Date.now();
    expect(await summaryFresh(db, libraryId, now)).toBe(false);
    await state(new Date(now - 60_000), null);
    expect(await summaryFresh(db, libraryId, now)).toBe(true);
    await state(new Date(now - 60_000), new Date(now - 30_000));
    expect(await summaryFresh(db, libraryId, now)).toBe(false);
    await state(new Date(now - 10_000), new Date(now - 30_000));
    expect(await summaryFresh(db, libraryId, now)).toBe(true);
  });

  it('falls back to the live counts once the last build is older than the limit', async () => {
    const now = Date.now();
    await state(new Date(now - SUMMARY_MAX_AGE_MS + 60_000), null);
    expect(await summaryFresh(db, libraryId, now)).toBe(true);
    await state(new Date(now - SUMMARY_MAX_AGE_MS - 60_000), null);
    expect(await summaryFresh(db, libraryId, now)).toBe(false);
  });
});

describe.skipIf(!process.env.TEST_DATABASE_URL)('Focus 2.0 summary vs live parity (db)', () => {
  let db: any;
  let sql: any;
  let app: FastifyInstance;
  const userA = randomUUID();
  const userB = randomUUID();
  const libraryId = randomUUID();
  const rootId = randomUUID();
  const rgIds: string[] = [];

  // 5 distinct albums covering Hi-Res, DSD, CD, Lossy, Bootleg, Live, Compilation, NULL year/country, listens & player_listens
  const albums = {
    hiResJazz: randomUUID(), // 24/96 FLAC, 1974, JP, Album, Jazz, Blue Note, played 30d ago (listens + linked player_listen -> 1 play)
    dsdLive: randomUUID(),   // DSF DSD, 1982, US, Album + Live, Rock + Holiday, played 2y ago (player_listens only -> stale_1y)
    cdComp: randomUUID(),    // 16/44.1 FLAC, 1995, GB, Album + Compilation, Electronic, Warp, unplayed by userA (played by userB!)
    lossyBoot: randomUUID(), // MP3, 2005, DE, EP + Bootleg, Punk, unplayed
    unknownNull: randomUUID(), // 16/44.1 FLAC, year=NULL, country=NULL, unidentified, unplayed
  };

  beforeAll(async () => {
    const made = await initDb(process.env.TEST_DATABASE_URL!);
    db = made.db;
    sql = made.client;
    await sql`insert into users (id, email, password_hash, role) values
      (${userA}, ${`f2a-${userA}@test.com`}, 'x', 'owner'),
      (${userB}, ${`f2b-${userB}@test.com`}, 'x', 'listener')`;
    await sql`insert into libraries (id, name, owner_user_id) values (${libraryId}, 'Focus2 Parity', ${userA})`;
    await sql`insert into scan_roots (id, library_id, path, display_name) values (${rootId}, ${libraryId}, '/mnt/music', 'Music')`;

    const makeRgAndRel = async (opts: {
      title: string;
      primaryType?: string | null;
      secondaryTypes?: string[];
      country?: string | null;
      status?: string;
      labels?: Array<{ name: string }>;
      genres?: string[];
    }) => {
      const rgId = randomUUID();
      const relId = randomUUID();
      rgIds.push(rgId);
      await sql`insert into release_groups (id, mbid, title, primary_type, secondary_types)
        values (${rgId}, ${randomUUID()}, ${opts.title}, ${opts.primaryType ?? null}, ${opts.secondaryTypes ?? []})`;
      await sql`insert into releases (id, release_group_id, mbid, title, country, status, labels)
        values (${relId}, ${rgId}, ${randomUUID()}, ${opts.title}, ${opts.country ?? null}, ${opts.status ?? 'Official'}, ${JSON.stringify(opts.labels ?? [])}::text::jsonb)`;
      for (const tag of opts.genres ?? []) {
        await sql`insert into entity_tags (entity_type, entity_id, tag, kind, source)
          values ('release_group', ${rgId}, ${tag}, 'genre', 'musicbrainz')`;
      }
      return { rgId, relId };
    };

    const addAlbumWithFile = async (opts: {
      albumId: string;
      title: string;
      year: number | null;
      state: string;
      rgId?: string | null;
      relId?: string | null;
      container: string;
      codec: string;
      lossless: boolean;
      bitDepth: number | null;
      sampleRate: number | null;
    }) => {
      const fileId = randomUUID();
      const trackId = randomUUID();
      await sql`insert into local_albums (id, library_id, cluster_key, title_guess, artist_guess, year_guess, formats, state, release_group_id, release_id)
        values (${opts.albumId}, ${libraryId}, ${`ck-${opts.albumId}`}, ${opts.title}, 'Artist', ${opts.year}, ${[opts.container]}, ${opts.state}, ${opts.rgId ?? null}, ${opts.relId ?? null})`;
      await sql`insert into files (id, library_id, scan_root_id, rel_path, container, codec, lossless, bit_depth, sample_rate, status, handler)
        values (${fileId}, ${libraryId}, ${rootId}, ${`${opts.albumId}/01.${opts.container}`}, ${opts.container}, ${opts.codec}, ${opts.lossless}, ${opts.bitDepth}, ${opts.sampleRate}, 'present', 'audio')`;
      await sql`insert into local_tracks (id, local_album_id, audio_file_id, disc_no, track_no, title_guess, origin)
        values (${trackId}, ${opts.albumId}, ${fileId}, 1, 1, 'Track 1', 'file')`;
    };

    const rg1 = await makeRgAndRel({ title: 'HiRes Jazz', primaryType: 'Album', country: 'jp', labels: [{ name: 'Blue Note' }], genres: ['Jazz'] });
    const rg2 = await makeRgAndRel({ title: 'DSD Live', primaryType: 'Album', secondaryTypes: ['Live'], country: 'US', genres: ['Rock', 'Holiday'] });
    const rg3 = await makeRgAndRel({ title: 'CD Comp', primaryType: 'Album', secondaryTypes: ['Compilation'], country: 'GB', labels: [{ name: 'Warp' }], genres: ['Electronic'] });
    const rg4 = await makeRgAndRel({ title: 'Lossy Boot', primaryType: 'EP', country: 'DE', status: 'Bootleg', genres: ['Punk'] });

    await addAlbumWithFile({ albumId: albums.hiResJazz, title: 'HiRes Jazz', year: 1974, state: 'matched', rgId: rg1.rgId, relId: rg1.relId, container: 'flac', codec: 'FLAC', lossless: true, bitDepth: 24, sampleRate: 96000 });
    await addAlbumWithFile({ albumId: albums.dsdLive, title: 'DSD Live', year: 1982, state: 'matched', rgId: rg2.rgId, relId: rg2.relId, container: 'dsf', codec: 'dsd_lsbf', lossless: true, bitDepth: 1, sampleRate: 2822400 });
    await addAlbumWithFile({ albumId: albums.cdComp, title: 'CD Comp', year: 1995, state: 'matched', rgId: rg3.rgId, relId: rg3.relId, container: 'flac', codec: 'FLAC', lossless: true, bitDepth: 16, sampleRate: 44100 });
    await addAlbumWithFile({ albumId: albums.lossyBoot, title: 'Lossy Boot', year: 2005, state: 'ignored', rgId: rg4.rgId, relId: rg4.relId, container: 'mp3', codec: 'MP3', lossless: false, bitDepth: null, sampleRate: 44100 });
    await addAlbumWithFile({ albumId: albums.unknownNull, title: 'Unknown Null', year: null, state: 'unidentified', container: 'flac', codec: 'FLAC', lossless: true, bitDepth: 16, sampleRate: 44100 });

    // Listens: userA played hiResJazz 30d ago (linked listen + player_listen => count 1, NOT 2)
    const listenId = randomUUID();
    await sql`insert into listens (id, library_id, user_id, release_group_id, listened_at, source)
      values (${listenId}, ${libraryId}, ${userA}, ${rg1.rgId}, now() - interval '30 days', 'player')`;
    await sql`insert into player_listens (user_id, library_id, local_album_id, release_group_id, started_at, ended_at, tracks_heard, tracks_total, listen_id)
      values (${userA}, ${libraryId}, ${albums.hiResJazz}, ${rg1.rgId}, now() - interval '30 days', now() - interval '30 days', 1, 1, ${listenId})`;
    // userA played dsdLive 400 days ago (player_listens only -> stale_1y)
    await sql`insert into player_listens (user_id, library_id, local_album_id, release_group_id, started_at, ended_at, tracks_heard, tracks_total)
      values (${userA}, ${libraryId}, ${albums.dsdLive}, ${rg2.rgId}, now() - interval '400 days', now() - interval '400 days', 1, 1)`;
    // userB played cdComp yesterday (must NOT affect userA!)
    await sql`insert into listens (library_id, user_id, release_group_id, listened_at, source)
      values (${libraryId}, ${userB}, ${rg3.rgId}, now() - interval '1 day', 'manual')`;

    // Populate album_filter_counts mirroring filterCountsRefresh.ts
    await sql`
      insert into album_filter_counts (
        album_id, library_id, release_group_id, state, format, containers, decade, labels, genres, gap_kinds, owned, decided,
        year_guess, country, primary_type, secondary_types, max_bit_depth, max_sample_rate, is_hi_res, is_dsd
      )
      select la.id, la.library_id, la.release_group_id, la.state,
             case when f.has_lossless and not coalesce(f.has_lossy, false) then 'lossless'
                  when f.has_lossless then 'mixed'
                  else 'lossy' end,
             coalesce(la.formats, '{}'),
             case when la.year_guess between 1900 and 2100 then (la.year_guess / 10) * 10 end,
             coalesce(lb.labels, '{}'),
             coalesce(g.genres, '{}'),
             '{}',
             false,
             '{}',
             case when la.year_guess between 1900 and 2100 then la.year_guess end,
             case when rel.country ~ '^[A-Za-z]{2}$' then upper(rel.country) end,
             rg.primary_type,
             coalesce((
               select array_agg(distinct s)
               from unnest(
                 coalesce(rg.secondary_types, '{}'::text[])
                 || case when rel.status = 'Bootleg' then array['Bootleg']::text[] else '{}'::text[] end
               ) as s
             ), '{}'::text[]),
             f.max_bit_depth,
             f.max_sample_rate,
             coalesce(f.is_hi_res, false),
             coalesce(f.is_dsd, false)
      from local_albums la
      left join release_groups rg on rg.id = la.release_group_id
      left join releases rel on rel.id = la.release_id
      left join lateral (
        select bool_or(af.lossless is true) as has_lossless,
               bool_or(not coalesce(af.lossless, false)) as has_lossy,
               max(af.bit_depth) filter (where af.status = 'present')::smallint as max_bit_depth,
               max(af.sample_rate) filter (where af.status = 'present')::integer as max_sample_rate,
               coalesce(bool_or(
                 lower(coalesce(af.codec, '')) in ('dsd', 'dsd_lsbf', 'dsd_msbf', 'dsd_lsbf_planar', 'dsd_msbf_planar')
                 or lower(coalesce(af.container, '')) in ('dsf', 'dff')
               ) filter (where af.status = 'present'), false) as is_dsd,
               coalesce(bool_or(
                 (coalesce(af.lossless, false) and (coalesce(af.bit_depth, 0) >= 24 or coalesce(af.sample_rate, 0) > 48000))
                 or lower(coalesce(af.codec, '')) in ('dsd', 'dsd_lsbf', 'dsd_msbf', 'dsd_lsbf_planar', 'dsd_msbf_planar')
                 or lower(coalesce(af.container, '')) in ('dsf', 'dff')
               ) filter (where af.status = 'present'), false) as is_hi_res
        from local_tracks lt join files af on af.id = lt.audio_file_id
        where lt.local_album_id = la.id) f on true
      left join lateral (
        select array_agg(l->>'name') as labels
        from releases r cross join lateral jsonb_array_elements(coalesce(r.labels, '[]'::jsonb)) l
        where r.id = la.release_id and l->>'name' is not null) lb on true
      left join lateral (
        select array_agg(distinct et.tag) as genres from entity_tags et
        where et.kind in ('genre', 'style') and et.entity_id in (la.release_group_id, la.release_id)) g on true
      where la.library_id = ${libraryId}`;

    app = Fastify({ logger: false });
    await errorHandler(app);
    app.addHook('preHandler', async (req) => {
      const uid = String(req.headers['x-test-user'] ?? userA);
      req.user = { id: uid, email: `${uid}@test.com`, role: 'owner' } as any;
    });
    await app.register(createAlbumsBrowseRoutes, { prefix: '/api/v1' });
    await app.ready();
  });

  afterAll(async () => {
    await app?.close();
    await sql`delete from libraries where id = ${libraryId}`;
    if (rgIds.length) await sql`delete from release_groups where id = any(${rgIds}::uuid[])`;
    await sql`delete from users where id in (${userA}, ${userB})`;
    await closeDb();
  });

  const liveFacets = async (qs: string, user = userA) => {
    bustFilterCountsCache(libraryId);
    // keep filter_rail_state absent/stale so the route runs the live SQL path
    await sql`delete from filter_rail_state where library_id = ${libraryId}`;
    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/libraries/${libraryId}/albums/facets${qs ? `?${qs}` : ''}`,
      headers: { 'x-test-user': user },
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.headers['x-tagave-facets']).toBe('live');
    return res.json();
  };

  const matchingIds = async (rawQuery: Record<string, unknown>, user = userA): Promise<string[]> => {
    const { conds } = albumQueryParts(libraryId, user, rawQuery);
    const rows = await db.select({ id: localAlbums.id }).from(localAlbums).where(and(...conds));
    return rows.map((r: { id: string }) => r.id).sort();
  };

  const cases: Array<{ name: string; raw: Record<string, unknown>; qs: string; expectedIds: string[] }> = [
    { name: 'unfiltered', raw: {}, qs: '', expectedIds: Object.values(albums) },
    { name: 'resolution=hi_res', raw: { resolution: ['hi_res'] }, qs: 'resolution=hi_res', expectedIds: [albums.hiResJazz, albums.dsdLive] },
    { name: 'resolution=dsd', raw: { resolution: ['dsd'] }, qs: 'resolution=dsd', expectedIds: [albums.dsdLive] },
    { name: 'resolution=cd', raw: { resolution: ['cd'] }, qs: 'resolution=cd', expectedIds: [albums.cdComp, albums.unknownNull] },
    { name: 'resolution=lossy', raw: { resolution: ['lossy'] }, qs: 'resolution=lossy', expectedIds: [albums.lossyBoot] },
    { name: 'not_resolution=[lossy,dsd]', raw: { not_resolution: ['lossy', 'dsd'] }, qs: 'not_resolution=lossy&not_resolution=dsd', expectedIds: [albums.hiResJazz, albums.cdComp, albums.unknownNull] },
    { name: 'min_bit_depth=24 & min_sample_rate=96000', raw: { min_bit_depth: '24', min_sample_rate: '96000' }, qs: 'min_bit_depth=24&min_sample_rate=96000', expectedIds: [albums.hiResJazz] },
    { name: 'release_type=Bootleg', raw: { release_type: ['Bootleg'] }, qs: 'release_type=Bootleg', expectedIds: [albums.lossyBoot] },
    { name: 'not_release_type=[Compilation,Bootleg] (NULL-safe)', raw: { not_release_type: ['Compilation', 'Bootleg'] }, qs: 'not_release_type=Compilation&not_release_type=Bootleg', expectedIds: [albums.hiResJazz, albums.dsdLive, albums.unknownNull] },
    { name: 'country=JP', raw: { country: ['JP'] }, qs: 'country=JP', expectedIds: [albums.hiResJazz] },
    { name: 'not_country=[US,DE] (NULL-safe)', raw: { not_country: ['US', 'DE'] }, qs: 'not_country=US&not_country=DE', expectedIds: [albums.hiResJazz, albums.cdComp, albums.unknownNull] },
    { name: 'not_decade=[1980] (NULL-safe)', raw: { not_decade: ['1980'] }, qs: 'not_decade=1980', expectedIds: [albums.hiResJazz, albums.cdComp, albums.lossyBoot, albums.unknownNull] },
    { name: 'year_from=1975&year_to=2000', raw: { year_from: '1975', year_to: '2000' }, qs: 'year_from=1975&year_to=2000', expectedIds: [albums.dsdLive, albums.cdComp] },
    { name: 'not_genre=[holiday,punk] (case-insensitive NOR)', raw: { not_genre: ['holiday', 'punk'] }, qs: 'not_genre=holiday&not_genre=punk', expectedIds: [albums.hiResJazz, albums.cdComp, albums.unknownNull] },
    { name: 'not_label=[Warp]', raw: { not_label: ['Warp'] }, qs: 'not_label=Warp', expectedIds: [albums.hiResJazz, albums.dsdLive, albums.lossyBoot, albums.unknownNull] },
    { name: 'not_state=[ignored]', raw: { not_state: ['ignored'] }, qs: 'not_state=ignored', expectedIds: [albums.hiResJazz, albums.dsdLive, albums.cdComp, albums.unknownNull] },
  ];

  it.each(cases)('summary and live facets match 100% for $name', async ({ raw, qs, expectedIds }) => {
    expect(summaryEligible(raw)).toBe(true);
    const live = await liveFacets(qs, userA);
    const summary = await summaryFilterCounts(db, libraryId, userA, raw);
    expect(summary).toEqual(live);
    expect(await matchingIds(raw, userA)).toEqual([...expectedIds].sort());
  });

  it('filters played, played_90d, stale_1y, unplayed, min_plays and max_plays per user without double-counting', async () => {
    expect(summaryEligible({ played: 'unplayed' })).toBe(false);
    expect(await matchingIds({ played: 'unplayed' }, userA)).toEqual([albums.cdComp, albums.lossyBoot, albums.unknownNull].sort());
    expect(await matchingIds({ review: 'unplayed' }, userA)).toEqual([albums.cdComp, albums.lossyBoot, albums.unknownNull].sort());
    expect(await matchingIds({ played: 'played' }, userA)).toEqual([albums.hiResJazz, albums.dsdLive].sort());
    expect(await matchingIds({ played: 'played_90d' }, userA)).toEqual([albums.hiResJazz]);
    expect(await matchingIds({ played: 'stale_1y' }, userA)).toEqual([albums.dsdLive]);
    // linked listen + player_listen on hiResJazz counts as 1 play (not 2)
    expect(await matchingIds({ min_plays: '1', max_plays: '1' }, userA)).toEqual([albums.hiResJazz, albums.dsdLive].sort());
    expect(await matchingIds({ min_plays: '2' }, userA)).toEqual([]);
    // User isolation: userB only played cdComp
    expect(await matchingIds({ played: 'played' }, userB)).toEqual([albums.cdComp]);
  });

  it('rejects inverted year_from > year_to with 400', async () => {
    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/libraries/${libraryId}/albums?year_from=2000&year_to=1990`,
      headers: { 'x-test-user': userA },
    });
    expect(res.statusCode).toBe(400);
  });
});
