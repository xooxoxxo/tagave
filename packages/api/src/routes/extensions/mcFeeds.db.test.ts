/**
 * The Music Connections feeds against the real server (registerApiRoutes and
 * its hooks) on a scratch database: the change log the triggers write
 * (0048), each capability's payloads, the bearer gate, the rate limit, the
 * cursor rules, and the package's conformance suite run against tagave
 * itself (spec §3, §5 Security, §6).
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import fastifyCookie from '@fastify/cookie';
import postgres from 'postgres';
import { CAPABILITY_DATA, FeedPageSchema, encodeCursor, runConformance, type Capability } from 'music-connections';
import type { AuthHandle } from '@tagave/auth';
import { dropMcCollectionRecord, landMcCollectionRecord, mcCollectionSource, nextFacetChanges, setMcEnabled, unplugLink, type McCollectionRecord } from '@tagave/db';
import { registerApiRoutes } from '../../app.js';
import { initAuth } from '../../middleware/auth.js';
import { TEST_PUBLIC_URL, createScratchDb, migrateAll, testAuth } from '../../testkit/authApp.js';
import { createTestUser, type TestUser } from '../../testkit/users.js';
import { hashToken, markIssued } from '../../lib/mcOAuth.js';
import { FAILED_LOOKUPS_PER_MINUTE, MAX_LANE_WAITING, createMcFeedRoutes, resetMcFeedLimits } from './mcFeeds.js';
import { fastifyTrustProxy, parseTrustProxy } from '@tagave/auth';
import { errorHandler } from '../../middleware/errorHandler.js';
import { FACET_OF, feedTuning, readFeed, type ServedCapability } from '../../lib/mcFeeds.js';

const adminUrl = process.env.TEST_DATABASE_URL;
const ALL = ['ratings:read', 'collection:read', 'listens:read', 'identity:read', 'offline_access'];

type Item = { key: string; op: 'upsert' | 'delete'; updated_at: string; data: any };
type Page = { items: Item[]; next: string; more: boolean };

describe.skipIf(!adminUrl)('music connections feeds (integration)', () => {
  let admin: postgres.Sql;
  let db: { url: string; name: string };
  let handle: AuthHandle;
  let sql: postgres.Sql;
  let app: FastifyInstance;
  let person: TestUser;
  let other: TestUser;
  let token: string;
  let clientId: string;

  const libraryId = randomUUID();
  const rgA = randomUUID();
  const rgB = randomUUID();
  const rgAMbid = randomUUID();
  const releaseA = randomUUID();
  const releaseAMbid = randomUUID();
  const sourceId = randomUUID();
  const itemA = randomUUID();
  const itemB = randomUUID();
  const itemC = randomUUID();
  const albumA = randomUUID();
  const rootId = randomUUID();
  const fileIds = [randomUUID(), randomUUID()];

  async function newToken(userId: string, scopes: string[], opts: { expired?: boolean; revoked?: boolean } = {}): Promise<string> {
    const t = `mca_${randomUUID()}`;
    await sql`insert into mc_oauth_tokens (family_id, client_id, user_id, scopes, access_token_hash, access_expires_at, revoked_at)
              values (${randomUUID()}, ${clientId}, ${userId}, ${scopes}, ${hashToken(t)},
                      ${opts.expired ? sql`now() - interval '1 minute'` : sql`now() + interval '1 hour'`},
                      ${opts.revoked ? sql`now()` : null})`;
    return t;
  }

  const get = (url: string, t: string | null = token) =>
    app.inject({ method: 'GET', url, headers: t ? { authorization: `Bearer ${t}` } : {} });

  async function page(cap: Capability, query = '', t = token): Promise<Page> {
    const res = await get(`/mc/v1/${cap}${query ? `?${query}` : ''}`, t);
    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    const body = res.json() as Page;
    expect(FeedPageSchema(CAPABILITY_DATA[cap]).safeParse(body).success).toBe(true);
    return body;
  }

  /** Every item of a feed, walked with `limit` per page. */
  async function all(cap: Capability, since = '', limit = 500): Promise<Page & { pages: number }> {
    const items: Item[] = [];
    let next = since;
    let pages = 0;
    for (;;) {
      const p = await page(cap, `limit=${limit}${next ? `&since=${encodeURIComponent(next)}` : ''}`);
      pages++;
      items.push(...p.items);
      if (!p.more) return { items, next: p.next || next, more: false, pages };
      next = p.next;
    }
  }

  /** The current cursor at the end of a feed (to read only what changes after). */
  const tail = async (cap: Capability) => (await all(cap)).next;
  const latest = (items: Item[], key: string) => items.filter((i) => i.key === key).at(-1);
  const logRows = async (cap: string, key: string) =>
    (await sql<Array<{ n: number }>>`select count(*)::int as n from facet_changes where facet = ${FACET_OF[cap as ServedCapability]} and key = ${key}`)[0]!.n;

  beforeAll(async () => {
    admin = postgres(adminUrl!, { max: 1, onnotice: () => undefined });
    db = await createScratchDb(adminUrl!, admin);
    await migrateAll(db.url);
    handle = testAuth(db.url);
    initAuth(handle);
    sql = postgres(db.url, { max: 3, onnotice: () => undefined });
    person = await createTestUser(handle, { role: 'listener' });
    other = await createTestUser(handle, { role: 'listener' });

    clientId = `mcc_${randomUUID()}`;
    await sql`insert into mc_oauth_clients (client_id, client_secret_hash, name, redirect_uri)
              values (${clientId}, ${hashToken('secret')}, 'review-gatherer', 'http://192.168.77.50/cb')`;
    token = await newToken(person.userId, ALL);

    await sql`insert into libraries (id, owner_user_id, name, created_at) values (${libraryId}, ${person.userId}, 'Home', now() - interval '1 day')`;
    // a second library, made later: not the one a link reads
    await sql`insert into libraries (owner_user_id, name) values (${person.userId}, 'Later')`;
    // off by default (Settings › Modules)
    await setMcEnabled(sql, true);
    await sql`insert into release_groups (id, mbid, title, artist_credit, discogs_master_id)
              values (${rgA}, ${rgAMbid}, 'Kind of Blue', ${sql.json(['Miles Davis'])}, 5460)`;
    // Discogs-only (no MusicBrainz group): a synthetic group from the master
    await sql`insert into release_groups (id, mbid, title, artist_credit, discogs_master_id)
              values (${rgB}, null, 'Obscure LP', ${sql.json(['Nobody'])}, 999001)`;
    await sql`insert into releases (id, release_group_id, mbid, title) values (${releaseA}, ${rgA}, ${releaseAMbid}, 'Kind of Blue')`;

    await sql`insert into user_reviews (library_id, user_id, release_group_id, rating, body_md)
              values (${libraryId}, ${person.userId}, ${rgA}, 3.5, 'secret prose that never leaves'),
                     (${libraryId}, ${other.userId}, ${rgA}, 1.0, 'someone else')`;
    await sql`insert into listens (library_id, user_id, release_group_id, listened_at, format)
              values (${libraryId}, ${person.userId}, ${rgA}, '2026-10-01T08:00:00Z', 'vinyl'),
                     (${libraryId}, ${person.userId}, ${rgA}, '2026-10-01T21:00:00Z', 'digital'),
                     (${libraryId}, ${person.userId}, ${rgA}, '2026-10-01T23:59:00Z', null),
                     (${libraryId}, ${person.userId}, ${rgA}, '2026-10-02T00:01:00Z', 'vinyl'),
                     (${libraryId}, ${other.userId}, ${rgA}, '2026-10-01T09:00:00Z', 'cd')`;

    await sql`insert into collection_sources (id, library_id, provider, username) values (${sourceId}, ${libraryId}, 'discogs', 'me')`;
    await sql`insert into collection_items (id, library_id, collection_source_id, provider_item_id, discogs_release_id, discogs_master_id, release_group_id, release_id, formats, basic_info, date_added)
              values (${itemA}, ${libraryId}, ${sourceId}, '1', 111, 5460, ${rgA}, ${releaseA},
                      ${sql.json([{ name: 'Vinyl', qty: 1, descriptions: ['LP', 'Album', 'Reissue'] }])},
                      ${sql.json({ title: 'Kind of Blue', artists: ['Miles Davis'] })}, '2020-05-01T00:00:00Z'),
                     (${itemB}, ${libraryId}, ${sourceId}, '2', 222, 999001, ${rgB}, null,
                      ${sql.json([{ name: 'CD', descriptions: ['Album'] }])},
                      ${sql.json({ title: 'Obscure LP', artists: ['Nobody'] })}, '2021-01-01T00:00:00Z'),
                     (${itemC}, ${libraryId}, ${sourceId}, '3', 777, 888, null, null,
                      ${sql.json([{ name: 'Cassette', descriptions: [] }])},
                      ${sql.json({ title: 'Tape Only', artists: ['Basement Band', 'Guest'] })}, '2019-03-03T00:00:00Z')`;

    await sql`insert into scan_roots (id, library_id, path, display_name) values (${rootId}, ${libraryId}, '/music', 'Music')`;
    await sql`insert into files (id, library_id, scan_root_id, rel_path, codec, handler)
              values (${fileIds[0]!}, ${libraryId}, ${rootId}, 'Miles/01.flac', 'FLAC', 'audio'),
                     (${fileIds[1]!}, ${libraryId}, ${rootId}, 'Miles/02.flac', 'FLAC', 'audio')`;
    await sql`insert into local_albums (id, library_id, cluster_key, state, release_id, release_group_id, title_guess, artist_guess, embedded_mbid)
              values (${albumA}, ${libraryId}, 'miles', 'matched', ${releaseA}, ${rgA}, 'Kind of Blue', 'Miles Davis', null)`;
    await sql`insert into local_tracks (local_album_id, audio_file_id) values (${albumA}, ${fileIds[0]!}), (${albumA}, ${fileIds[1]!})`;
    await sql`insert into album_matches (library_id, local_album_id, release_id, distance, status, decided_by, source)
              values (${libraryId}, ${albumA}, ${releaseA}, 0.08, 'confirmed', 'user', 'mb_search')`;

    app = Fastify({ logger: false });
    await app.register(fastifyCookie);
    await registerApiRoutes(app, { backupService: { dir: '/nonexistent' } as never });
    await app.ready();
  });

  afterAll(async () => {
    await app?.close();
    await handle?.close();
    await sql?.end({ timeout: 2 });
    if (db) await admin.unsafe(`drop database if exists ${db.name} with (force)`).catch(() => undefined);
    await admin?.end({ timeout: 2 });
  });

  beforeEach(() => resetMcFeedLimits());

  // ── payloads ─────────────────────────────────────────────────────────────

  it('ratings: 3.5 arrives as 7 with raw "3.5", the person’s own only, no prose', async () => {
    const p = await page('ratings');
    expect(p.items).toHaveLength(1);
    const [item] = p.items;
    expect(item).toMatchObject({ key: rgA, op: 'upsert' });
    expect(item!.data).toEqual({
      album: { rg_mbid: rgAMbid, release_mbid: releaseAMbid, discogs_master_id: 5460, discogs_release_id: 111, artist: 'Miles Davis', title: 'Kind of Blue' },
      rating: 7, rating_raw: '3.5', scale: '0-5', favorite: false, rated_at: expect.any(String),
    });
    const raw = JSON.stringify(p);
    expect(raw).not.toContain('secret prose');
    expect(raw).not.toContain('someone else');
    expect(raw).not.toContain('"rating":2'); // the other person's 1.0
  });

  it('ratings: a cleared rating is a tombstone, never a 0; rating again brings it back', async () => {
    const since = await tail('ratings');
    await sql`update user_reviews set rating = null where user_id = ${person.userId} and release_group_id = ${rgA}`;
    let after = await all('ratings', since);
    expect(after.items).toEqual([{ key: rgA, op: 'delete', updated_at: expect.any(String), data: null }]);
    // editing only the text is no change to the feed
    await sql`update user_reviews set body_md = 'edited' where user_id = ${person.userId}`;
    expect((await all('ratings', after.next)).items).toEqual([]);
    await sql`update user_reviews set rating = 4.5 where user_id = ${person.userId} and release_group_id = ${rgA}`;
    after = await all('ratings', after.next);
    expect(after.items.map((i) => [i.op, i.data?.rating, i.data?.rating_raw])).toEqual([['upsert', 9, '4.5']]);
    await sql`update user_reviews set rating = 3.5 where user_id = ${person.userId} and release_group_id = ${rgA}`;
  });

  it('ratings: a deleted review is a tombstone', async () => {
    const rg = randomUUID();
    await sql`insert into release_groups (id, mbid, title) values (${rg}, ${randomUUID()}, 'Short-lived')`;
    await sql`insert into user_reviews (library_id, user_id, release_group_id, rating) values (${libraryId}, ${person.userId}, ${rg}, 2.0)`;
    const since = await tail('ratings');
    await sql`delete from user_reviews where release_group_id = ${rg}`;
    expect((await all('ratings', since)).items).toEqual([{ key: rg, op: 'delete', updated_at: expect.any(String), data: null }]);
    // the log only appends (both rows stay until mc.purge), and a snapshot serves the key once
    expect(await logRows('ratings', rg)).toBe(2);
    expect((await all('ratings')).items.filter((i) => i.key === rg)).toEqual([{ key: rg, op: 'delete', updated_at: expect.any(String), data: null }]);
  });

  it('collection: Discogs copies and local files, aggregated per album', async () => {
    const { items } = await all('collection');
    const a = latest(items, rgA);
    expect(a?.data).toEqual({
      album: { rg_mbid: rgAMbid, release_mbid: releaseAMbid, discogs_master_id: 5460, discogs_release_id: 111, artist: 'Miles Davis', title: 'Kind of Blue' },
      formats: [{ kind: 'vinyl', detail: 'LP, Album, Reissue' }, { kind: 'digital', detail: 'FLAC' }],
      acquired_at: '2020-05-01T00:00:00.000Z',
    });
  });

  it('collection: a Discogs copy with no MBID is emitted, never dropped', async () => {
    const { items } = await all('collection');
    // mapped to a Discogs-only release group
    expect(latest(items, rgB)?.data).toEqual({
      album: { rg_mbid: null, discogs_master_id: 999001, discogs_release_id: 222, artist: 'Nobody', title: 'Obscure LP' },
      formats: [{ kind: 'cd', detail: 'Album' }],
      acquired_at: '2021-01-01T00:00:00.000Z',
    });
    // mapped to nothing at all: keyed by its Discogs release
    expect(latest(items, 'discogs-release:777')?.data).toEqual({
      album: { rg_mbid: null, discogs_master_id: 888, discogs_release_id: 777, artist: 'Basement Band, Guest', title: 'Tape Only' },
      formats: [{ kind: 'cassette' }],
      acquired_at: '2019-03-03T00:00:00.000Z',
    });
  });

  it('collection: removed from Discogs is a delete; mapping later moves the key', async () => {
    const since = await tail('collection');
    await sql`update collection_items set removed_at = now() where id = ${itemB}`;
    let p = await all('collection', since);
    expect(p.items.map((i) => [i.key, i.op])).toEqual([[rgB, 'delete']]);
    await sql`update collection_items set removed_at = null where id = ${itemB}`;

    // the unmapped copy gets mapped: its old key goes, the group's key comes
    const rgC = randomUUID();
    await sql`insert into release_groups (id, mbid, title, discogs_master_id) values (${rgC}, ${randomUUID()}, 'Tape Only', 888)`;
    p = await all('collection', p.next);
    await sql`update collection_items set release_group_id = ${rgC} where id = ${itemC}`;
    p = await all('collection', p.next);
    expect(p.items).toHaveLength(2);
    expect(p.items.map((i) => [i.key, i.op])).toEqual(expect.arrayContaining([['discogs-release:777', 'delete'], [rgC, 'upsert']]));
    await sql`update collection_items set release_group_id = null where id = ${itemC}`;
  });

  it('collection: what tagave pulled from a linked app never goes back out (the loop rule), not even as a delete', async () => {
    const since = await tail('collection');
    // a link to the pass and its collection, landed the way connections.pull lands it
    const linkId = randomUUID();
    await sql`insert into mc_links (id, user_id, remote_url, manifest, client_id, sealed_tokens, scopes, requested_scopes, state)
              values (${linkId}, ${person.userId}, 'https://music-id.example.com', ${sql.json({ service: 'music-id' })}, 'cid', '',
                      ${['collection:read']}, ${['collection:read']}, 'active')`;
    const source = await mcCollectionSource(sql, { id: linkId, service: 'music-id' });
    expect(source?.libraryId).toBe(libraryId);
    const rgOnlyThere = randomUUID();
    await sql`insert into release_groups (id, mbid, title) values (${rgOnlyThere}, ${randomUUID()}, 'Only at the pass')`;
    const record = (key: string, over: Partial<McCollectionRecord>): McCollectionRecord => ({
      key, releaseGroupId: null, releaseId: null, discogsReleaseId: null, discogsMasterId: null,
      artist: 'Robin', title: 'Field Recordings', formats: [{ kind: 'vinyl' }], acquiredAt: '2026-11-01T00:00:00Z', ...over,
    });
    // an album tagave has nowhere else, one tagave's own Discogs copy also holds (rgA), and one with no album
    await landMcCollectionRecord(sql, source!.id, record('discogs:5001', { releaseGroupId: rgOnlyThere, discogsReleaseId: 5001 }));
    await landMcCollectionRecord(sql, source!.id, record('discogs:5002', { releaseGroupId: rgA, discogsReleaseId: 111, formats: [{ kind: 'cassette' }] }));
    await landMcCollectionRecord(sql, source!.id, record('discogs:5003', { discogsReleaseId: 5003 }));
    let p = await all('collection', since);
    expect(p.items).toEqual([]);
    const snapshot = (await all('collection')).items;
    expect(snapshot.map((i) => i.key)).not.toContain(rgOnlyThere);
    expect(snapshot.map((i) => i.key)).not.toContain('discogs-release:5003');
    // rgA is tagave's own: its formats are its own copy's and files', never the pass's cassette
    expect(latest(snapshot, rgA)?.data.formats).toEqual([{ kind: 'vinyl', detail: 'LP, Album, Reissue' }, { kind: 'digital', detail: 'FLAC' }]);
    expect(JSON.stringify(snapshot)).not.toContain('Field Recordings');
    // the pass deletes them, then the link goes: still nothing, not even a tombstone
    await dropMcCollectionRecord(sql, source!.id, 'discogs:5001');
    await unplugLink(sql, linkId, person.userId);
    p = await all('collection', p.next);
    expect(p.items).toEqual([]);
    expect(await logRows('collection', rgOnlyThere)).toBe(0);
    expect(await logRows('collection', 'discogs-release:5003')).toBe(0);
    await sql`delete from mc_links where id = ${linkId}`;
  });

  it('listens: a daily aggregate per album, the person’s own', async () => {
    const { items } = await all('listens');
    const byKey = Object.fromEntries(items.filter((i) => i.op === 'upsert').map((i) => [i.key, i.data]));
    expect(byKey[`${rgA}:2026-10-01`]).toMatchObject({ date: '2026-10-01', count: 3, formats: ['digital', 'vinyl'] });
    expect(byKey[`${rgA}:2026-10-02`]).toMatchObject({ date: '2026-10-02', count: 1, formats: ['vinyl'] });
    expect(byKey[`${rgA}:2026-10-01`].album).toMatchObject({ rg_mbid: rgAMbid, artist: 'Miles Davis', title: 'Kind of Blue' });
    expect(JSON.stringify(items)).not.toContain('"cd"'); // the other person's listen
  });

  it('identity: the matched release, with how sure tagave is', async () => {
    const { items } = await all('identity');
    expect(latest(items, rgA)?.data).toEqual({
      album: { rg_mbid: rgAMbid, release_mbid: releaseAMbid, discogs_master_id: 5460, discogs_release_id: 111, artist: 'Miles Davis', title: 'Kind of Blue' },
      local_key: rgA, provenance: 'manual', confidence: 1,
    });
    const since = (await all('identity')).next;
    await sql`update album_matches set status = 'auto', decided_by = 'system' where local_album_id = ${albumA}`;
    const p = await all('identity', since);
    expect(p.items.map((i) => [i.key, i.data?.provenance, i.data?.confidence])).toEqual([[rgA, 'auto', 0.92]]);
    await sql`update album_matches set status = 'confirmed', decided_by = 'user' where local_album_id = ${albumA}`;
  });

  describe('identity of a model match', () => {
    // The fixture's own match, put back after each test whatever it did, so
    // a failing test cannot leave the album as-is or matched by a model.
    let original: string;
    beforeAll(async () => {
      original = (await sql<Array<{ id: string }>>`select id from album_matches where local_album_id = ${albumA} and status = 'confirmed'`)[0]!.id;
    });
    afterEach(async () => {
      await sql`update local_albums set state = 'matched', release_id = ${releaseA}, release_group_id = ${rgA}, updated_at = now() where id = ${albumA}`;
      await sql`delete from album_matches where local_album_id = ${albumA} and id <> ${original}`;
      await sql`update album_matches set status = 'confirmed', decided_by = 'user', decided_kind = 'unknown', decided_by_user_id = null,
                       probability = null, release_group_only = false, reason = null, release_id = ${releaseA}, distance = 0.08, source = 'mb_search'
                 where id = ${original}`;
    });

    // A decision model's accept: automatic, with its calibrated probability.
    const modelMatch = () => sql`update album_matches set status = 'auto', decided_by = 'system', decided_kind = 'model', probability = 0.9940, decided_by_user_id = null
                                  where local_album_id = ${albumA} and status in ('auto', 'confirmed')`;

    it('identity: a model match is auto, with the model probability as confidence', async () => {
      const since = await tail('identity');
      await modelMatch();
      const p = await all('identity', since);
      expect(p.items.map((i) => [i.key, i.op, i.data?.provenance, i.data?.confidence])).toEqual([[rgA, 'upsert', 'auto', 0.994]]);
    });

    it('identity: "any edition" on a model match makes it manual, and logs the change', async () => {
      await modelMatch();
      const since = await tail('identity');
      const rows = await logRows('identity', rgA);
      // what POST …/match-any-edition writes: the kind and who, status unchanged
      await sql`update album_matches set release_group_only = true, reason = coalesce(reason || '; ', '') || 'any edition (owner)',
                       decided_by = 'user', decided_kind = 'user', decided_by_user_id = ${person.userId}
                 where local_album_id = ${albumA} and status in ('auto', 'confirmed')`;
      expect(await logRows('identity', rgA)).toBe(rows + 1);
      const p = await all('identity', since);
      expect(p.items.map((i) => [i.key, i.op, i.data?.provenance, i.data?.confidence])).toEqual([[rgA, 'upsert', 'manual', 1]]);
    });

    it('identity: keeping a model-matched album as-is retracts its identity', async () => {
      await modelMatch();
      const since = await tail('identity');
      // what POST /albums/:id/as-is writes
      await sql`update local_albums set state = 'as_is', updated_at = now() where id = ${albumA}`;
      const p = await all('identity', since);
      expect(p.items.map((i) => [i.key, i.op])).toEqual([[rgA, 'delete']]);
    });

    it('identity: a hand accept replacing a model match is manual', async () => {
      await modelMatch();
      const since = await tail('identity');
      // what POST /albums/:id/match writes: the live row rejected, then the person's
      await sql`update album_matches set status = 'rejected' where local_album_id = ${albumA} and status in ('auto', 'confirmed')`;
      await sql`insert into album_matches (library_id, local_album_id, release_id, distance, status, decided_by, source, reason, decided_kind, decided_by_user_id)
                values (${libraryId}, ${albumA}, ${releaseA}, 0.08, 'confirmed', 'user', 'mb_search', 'accepted in review queue', 'user', ${person.userId})`;
      await sql`update local_albums set state = 'matched', release_id = ${releaseA}, release_group_id = ${rgA}, updated_at = now() where id = ${albumA}`;
      const p = await all('identity', since);
      expect(p.items.length).toBeGreaterThan(0);
      expect(p.items.map((i) => [i.key, i.op, i.data?.provenance, i.data?.confidence])).toContainEqual([rgA, 'upsert', 'manual', 1]);
      expect(latest(p.items, rgA)?.data).toMatchObject({ provenance: 'manual', confidence: 1 });
    });
  });

  it('a release group’s MBID change reaches every feed that names it', async () => {
    const cursors = Object.fromEntries(await Promise.all((['ratings', 'collection', 'listens', 'identity'] as const).map(async (c) => [c, await tail(c)])));
    const newMbid = randomUUID();
    await sql`update release_groups set mbid = ${newMbid} where id = ${rgA}`;
    for (const cap of ['ratings', 'collection', 'listens', 'identity'] as const) {
      const p = await all(cap, cursors[cap]);
      expect(p.items.length).toBeGreaterThan(0);
      for (const i of p.items) expect(i.data.album.rg_mbid).toBe(newMbid);
    }
    await sql`update release_groups set mbid = ${rgAMbid} where id = ${rgA}`;
  });

  // ── the change log ───────────────────────────────────────────────────────

  it('one row per key per statement, and nothing for a rewrite that changes nothing', async () => {
    const before = await logRows('listens', `${rgA}:2026-09-30`);
    expect(before).toBe(0);
    await sql`insert into listens (library_id, user_id, release_group_id, listened_at)
              select ${libraryId}, ${person.userId}, ${rgA}, '2026-09-30T10:00:00Z'::timestamptz + make_interval(mins => g)
                from generate_series(1, 25) g`;
    expect(await logRows('listens', `${rgA}:2026-09-30`)).toBe(1);

    // collection.sync rewrites every copy with the values it already has
    const n = (await sql<Array<{ n: number }>>`select count(*)::int as n from facet_changes`)[0]!.n;
    const maxId = (await sql<Array<{ m: string }>>`select max(id)::text as m from facet_changes`)[0]!.m;
    await sql`update collection_items set formats = formats, basic_info = basic_info, last_seen_at = now() where library_id = ${libraryId}`;
    await sql`update local_albums set identify_attempts = identify_attempts + 1, updated_at = now() where library_id = ${libraryId}`;
    await sql`update files set last_seen_at = now(), status = status where library_id = ${libraryId}`;
    expect((await sql<Array<{ n: number }>>`select count(*)::int as n from facet_changes where id > ${maxId}::bigint`)[0]!.n).toBe(0);
    expect((await sql<Array<{ n: number }>>`select count(*)::int as n from facet_changes`)[0]!.n).toBe(n);
  });

  it('files going missing change the album’s formats, logged once for the album', async () => {
    const since = await tail('collection');
    await sql`update files set status = 'missing' where id = any(${fileIds}::uuid[])`;
    const p = await all('collection', since);
    expect(p.items).toHaveLength(1);
    expect(p.items[0]).toMatchObject({ key: rgA, op: 'upsert' });
    expect(p.items[0]!.data.formats).toEqual([{ kind: 'vinyl', detail: 'LP, Album, Reissue' }]);
    await sql`update files set status = 'present' where id = any(${fileIds}::uuid[])`;
  });

  it('deleting a person takes their rows with them (no tombstone, no error)', async () => {
    const gone = await createTestUser(handle, { role: 'listener' });
    await sql`insert into user_reviews (library_id, user_id, release_group_id, rating) values (${libraryId}, ${gone.userId}, ${rgA}, 5)`;
    await sql`insert into listens (library_id, user_id, release_group_id, listened_at) values (${libraryId}, ${gone.userId}, ${rgA}, now())`;
    expect((await sql`select 1 from facet_changes where user_id = ${gone.userId}`).length).toBe(2);
    await sql`delete from users where id = ${gone.userId}`;
    expect((await sql`select 1 from facet_changes where user_id = ${gone.userId}`).length).toBe(0);
  });

  it('a change is served only once every transaction that started before it has ended', async () => {
    const since = await tail('ratings');
    const open = await sql.reserve();
    try {
      await open`begin`;
      await open`select pg_current_xact_id()`; // a writer, still open
      await sql`update user_reviews set rating = 2.5 where user_id = ${person.userId} and release_group_id = ${rgA}`;
      // committed, but a transaction older than it could still add an earlier row
      expect((await all('ratings', since)).items).toEqual([]);
      await open`commit`;
      expect((await all('ratings', since)).items.map((i) => i.data?.rating)).toEqual([5]);
    } finally {
      await open`rollback`.catch(() => undefined); // never hand back a connection mid-transaction
      open.release();
    }
    await sql`update user_reviews set rating = 3.5 where user_id = ${person.userId} and release_group_id = ${rgA}`;
  });

  // ── the op is the reader's, not the writer's ─────────────────────────────

  it('a delete row whose key has data when read is served as an upsert', async () => {
    const since = await tail('collection');
    await sql`insert into facet_changes (facet, key, op, user_id, library_id) values ('album.collection@1', ${rgA}, 'delete', null, ${libraryId})`;
    const p = await all('collection', since);
    expect(p.items.map((i) => [i.key, i.op])).toEqual([[rgA, 'upsert']]);
    expect(p.items[0]!.data.formats.length).toBeGreaterThan(0);
  });

  it('two writers racing on one album: the live album is served, not the stale delete', async () => {
    // K has one Discogs copy and no files. A removes the copy while B adds a
    // matched album with a file; each logs K in its own snapshot: B (upsert,
    // it still sees the copy) first, then A (delete, it cannot see B's album).
    const k = randomUUID();
    const copy = randomUUID();
    const album = randomUUID();
    const file = randomUUID();
    await sql`insert into release_groups (id, mbid, title) values (${k}, ${randomUUID()}, 'Raced')`;
    await sql`insert into collection_items (id, library_id, collection_source_id, provider_item_id, release_group_id, formats)
              values (${copy}, ${libraryId}, ${sourceId}, ${`race-${copy}`}, ${k}, ${sql.json([{ name: 'Vinyl', descriptions: [] }])})`;
    const since = await tail('collection');
    const a = await sql.reserve();
    const b = await sql.reserve();
    try {
      await b`begin`;
      await b`insert into files (id, library_id, scan_root_id, rel_path, codec, handler) values (${file}, ${libraryId}, ${rootId}, ${`race/${file}.flac`}, 'FLAC', 'audio')`;
      await b`insert into local_albums (id, library_id, cluster_key, state, release_group_id) values (${album}, ${libraryId}, ${`race-${album}`}, 'matched', ${k})`;
      await b`insert into local_tracks (local_album_id, audio_file_id) values (${album}, ${file})`;
      await a`begin`;
      await a`update collection_items set removed_at = now() where id = ${copy}`;
      await b`commit`;
      await a`commit`;
    } finally {
      await a`rollback`.catch(() => undefined);
      await b`rollback`.catch(() => undefined);
      a.release();
      b.release();
    }
    const ops = (await sql<Array<{ op: string }>>`select op from facet_changes where facet = 'album.collection@1' and key = ${k} order by changed_at, id`).map((r) => r.op);
    expect(ops.at(-1)).toBe('delete'); // the race left a stale delete as the newest row
    const p = await all('collection', since);
    expect(p.items.filter((i) => i.key === k).map((i) => [i.op, i.data?.formats])).toEqual([['upsert', [{ kind: 'digital', detail: 'FLAC' }]]]);
  });

  it('two writers logging one key never wait on each other', async () => {
    const a = await sql.reserve();
    const b = await sql.reserve();
    try {
      await a`begin`;
      await a`insert into collection_items (library_id, collection_source_id, provider_item_id, release_group_id) values (${libraryId}, ${sourceId}, ${`w1-${randomUUID()}`}, ${rgA})`;
      await b`begin`;
      await b`set local lock_timeout = '100ms'`;
      await b`insert into collection_items (library_id, collection_source_id, provider_item_id, release_group_id) values (${libraryId}, ${sourceId}, ${`w2-${randomUUID()}`}, ${rgA})`;
      await b`update user_reviews set rating = 3.0 where user_id = ${other.userId} and release_group_id = ${rgA}`;
      await b`commit`;
      await a`commit`;
    } finally {
      await a`rollback`.catch(() => undefined);
      await b`rollback`.catch(() => undefined);
      a.release();
      b.release();
    }
    await sql`delete from collection_items where provider_item_id like 'w_-%'`;
    await sql`update user_reviews set rating = 1.0 where user_id = ${other.userId}`;
  });

  it('a key logged many times appears once per page, and the cursor is the last row served', async () => {
    const since = await tail('ratings');
    for (const r of [2, 2.5, 3, 4]) await sql`update user_reviews set rating = ${r} where user_id = ${person.userId} and release_group_id = ${rgA}`;
    const res = await get(`/mc/v1/ratings?since=${since}`);
    const p = res.json() as Page;
    expect(p.items.map((i) => [i.key, i.data?.rating])).toEqual([[rgA, 8]]);
    // nothing after that cursor: it is the last row, not an earlier duplicate
    expect((await all('ratings', p.next)).items).toEqual([]);
    // paged one row at a time, every row is its own page and the newest value comes last
    const one = await all('ratings', since, 1);
    expect(one.items.at(-1)?.data?.rating).toBe(8);
    await sql`update user_reviews set rating = 3.5 where user_id = ${person.userId} and release_group_id = ${rgA}`;
  });

  it('warns once while a long transaction holds the feeds back', async () => {
    const warnings: string[] = [];
    const scope = { userId: person.userId, libraryId };
    const saved = feedTuning.horizonLagWarnMs;
    try {
      feedTuning.horizonLagWarnMs = -1; // any lag counts
      await readFeed(sql, 'ratings', scope, null, 10, (m) => warnings.push(m));
      await readFeed(sql, 'ratings', scope, null, 10, (m) => warnings.push(m));
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toMatch(/holds the feeds back/);
      feedTuning.horizonLagWarnMs = 60 * 60_000; // caught up: the episode ends
      await readFeed(sql, 'ratings', scope, null, 10, (m) => warnings.push(m));
      feedTuning.horizonLagWarnMs = -1;
      await readFeed(sql, 'ratings', scope, null, 10, (m) => warnings.push(m));
      expect(warnings).toHaveLength(2);
    } finally {
      feedTuning.horizonLagWarnMs = saved;
    }
  });

  // ── paging and cursors ───────────────────────────────────────────────────

  it('pages with an advancing cursor and ends with more: false', async () => {
    const one = await all('listens', '', 1);
    const whole = await all('listens');
    expect(one.pages).toBeGreaterThan(2);
    // a key logged again shows once per page, so paging smaller may serve it
    // more often, but the newest item of every key is the same either way
    const newest = (items: Item[]) => Object.fromEntries(items.map((i) => [i.key, i]));
    expect(newest(one.items)).toEqual(newest(whole.items));
    expect(new Set(whole.items.map((i) => i.key)).size).toBe(whole.items.length);
    // the end cursor is stable: nothing new, nothing served
    expect((await all('listens', whole.next)).items).toEqual([]);
  });

  it('an invalid cursor is 400', async () => {
    expect((await get('/mc/v1/ratings?since=%%%garbage')).statusCode).toBe(400);
    expect((await get(`/mc/v1/ratings?since=${encodeCursor({ t: '2026-02-31T00:00:00Z', id: '1' })}`)).statusCode).toBe(400);
  });

  describe('old cursors (a quiet feed keeps old rows)', () => {
    let quiet: TestUser;
    let quietToken: string;
    const DAY = 86_400_000;

    /** Every page of the quiet person's ratings, with the default limit. */
    async function walk(since = ''): Promise<{ items: Item[]; next: string; pages: number }> {
      const items: Item[] = [];
      let next = since;
      let pages = 0;
      for (;;) {
        const res = await get(`/mc/v1/ratings${next ? `?since=${encodeURIComponent(next)}` : ''}`, quietToken);
        expect(res.statusCode).toBe(200);
        const p = res.json() as Page;
        pages++;
        items.push(...p.items);
        if (!p.more) return { items, next: p.next || next, pages };
        next = p.next;
      }
    }

    beforeAll(async () => {
      quiet = await createTestUser(handle, { role: 'listener' });
      quietToken = await newToken(quiet.userId, ALL);
      // 600 changes, all 100 days old: more than one page of the default 500
      await sql`insert into facet_changes (facet, key, op, user_id, library_id, changed_at)
                select 'album.rating@1', gen_random_uuid()::text, 'delete', ${quiet.userId}, ${libraryId},
                       now() - interval '100 days' + make_interval(secs => g / 1000.0)
                  from generate_series(1, 600) g`;
    });

    afterAll(async () => {
      await sql`delete from facet_purge_marks where user_id = ${quiet.userId}`;
      await sql`delete from facet_changes where user_id = ${quiet.userId}`;
    });

    it('a feed larger than a page, all 100 days old, pages to the end without a 410', async () => {
      const whole = await walk();
      expect(whole.pages).toBe(2);
      expect(whole.items).toHaveLength(600);
    });

    it('a 100-day-old cursor on a feed with nothing new is 200 with no items', async () => {
      const { next } = await walk();
      expect(Date.now() - Date.parse(JSON.parse(Buffer.from(next, 'base64url').toString()).t)).toBeGreaterThan(99 * DAY);
      const res = await get(`/mc/v1/ratings?since=${encodeURIComponent(next)}`, quietToken);
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ items: [], next, more: false });
    });

    it('a cursor at or before the feed’s purge mark is 410; one after it, or another feed’s, is 200', async () => {
      const mark = '2026-05-01T10:00:00.123456Z';
      await sql`insert into facet_purge_marks (facet, library_id, user_id, purged_through)
                values ('album.rating@1', ${libraryId}, ${quiet.userId}, ${mark}::text::timestamptz)`;
      const at = (t: string, cap = 'ratings') => get(`/mc/v1/${cap}?since=${encodeCursor({ t, id: '1' })}`, quietToken);
      for (const t of ['2026-05-01T10:00:00.123456Z', '2026-05-01T10:00:00.123455Z', '2026-04-01T00:00:00Z']) {
        const res = await at(t);
        expect(res.statusCode).toBe(410);
        expect(res.headers['cache-control']).toBe('no-store');
      }
      expect((await at('2026-05-01T10:00:00.123457Z')).statusCode).toBe(200);
      // the mark is the quiet person's ratings only: not the listens, not another person's ratings
      expect((await at('2026-04-01T00:00:00Z', 'listens')).statusCode).toBe(200);
      expect((await get(`/mc/v1/ratings?since=${encodeCursor({ t: '2026-04-01T00:00:00Z', id: '1' })}`)).statusCode).toBe(200);
    });
  });

  // ── the bearer gate ──────────────────────────────────────────────────────

  it('every feed and schema is 404 while Music Connections is off, and served again once on', async () => {
    await setMcEnabled(sql, false);
    try {
      for (const url of ['/mc/v1/ratings', '/mc/v1/collection', '/mc/v1/listens', '/mc/v1/identity', '/mc/v1/schema/ratings.json']) {
        expect((await get(url)).statusCode).toBe(404);
      }
    } finally {
      await setMcEnabled(sql, true);
    }
    expect((await get('/mc/v1/ratings')).statusCode).toBe(200);
  });

  it('refuses by default: no, unknown, expired or revoked token, or a disabled client, is 401', async () => {
    const expired = await newToken(person.userId, ALL, { expired: true });
    const revoked = await newToken(person.userId, ALL, { revoked: true });
    for (const t of [null, 'mca_nope', expired, revoked]) {
      const res = await get('/mc/v1/ratings', t);
      expect(res.statusCode).toBe(401);
      expect(res.headers['www-authenticate']).toMatch(/^Bearer /);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.body).not.toContain('Kind of Blue');
    }
    expect((await app.inject({ method: 'GET', url: '/mc/v1/ratings', headers: { authorization: `Basic ${token}` } })).statusCode).toBe(401);

    const otherClient = `mcc_${randomUUID()}`;
    await sql`insert into mc_oauth_clients (client_id, client_secret_hash, name, redirect_uri, disabled_at)
              values (${otherClient}, ${hashToken('s')}, 'off', 'http://10.0.0.2/cb', now())`;
    const t = `mca_${randomUUID()}`;
    await sql`insert into mc_oauth_tokens (family_id, client_id, user_id, scopes, access_token_hash, access_expires_at)
              values (${randomUUID()}, ${otherClient}, ${person.userId}, ${ALL}, ${hashToken(t)}, now() + interval '1 hour')`;
    expect((await get('/mc/v1/ratings', t)).statusCode).toBe(401);
  });

  it('a token without the capability’s scope is 403 there and 200 where it was granted', async () => {
    const t = await newToken(person.userId, ['collection:read']);
    const res = await get('/mc/v1/ratings', t);
    expect(res.statusCode).toBe(403);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['www-authenticate']).toContain('insufficient_scope');
    expect((await get('/mc/v1/collection', t)).statusCode).toBe(200);
    // offline_access alone grants no data
    expect((await get('/mc/v1/listens', await newToken(person.userId, ['offline_access']))).statusCode).toBe(403);
  });

  it('a token of another person reads that person’s ratings, not this one’s', async () => {
    const t = await newToken(other.userId, ALL);
    const p = await page('ratings', '', t);
    expect(p.items.map((i) => [i.key, i.data?.rating])).toEqual([[rgA, 2]]);
  });

  it('more than 60 calls a minute on one token is 429 with Retry-After', async () => {
    const t = await newToken(person.userId, ALL);
    for (let i = 0; i < 60; i++) expect((await get('/mc/v1/identity?limit=1', t)).statusCode).toBe(200);
    const res = await get('/mc/v1/identity?limit=1', t);
    expect(res.statusCode).toBe(429);
    expect(Number(res.headers['retry-after'])).toBeGreaterThanOrEqual(1);
    expect(Number(res.headers['retry-after'])).toBeLessThanOrEqual(60);
    expect(res.headers['cache-control']).toBe('no-store');
    // another token is counted on its own
    expect((await get('/mc/v1/identity?limit=1')).statusCode).toBe(200);
  });

  // ── tokens that are not valid ────────────────────────────────────────────

  const bogus = (i: number | string) => `mca_bogus-${i}`.padEnd(47, 'x');
  const from = (target: FastifyInstance, ip: string, t: string, xff?: string) =>
    target.inject({ method: 'GET', url: '/mc/v1/identity?limit=1', remoteAddress: ip, headers: { authorization: `Bearer ${t}`, ...(xff ? { 'x-forwarded-for': xff } : {}) } });

  it('the scheme in any case reaches the feed (RFC 7235)', async () => {
    const t = await newToken(person.userId, ALL);
    for (const scheme of ['bearer', 'BEARER']) {
      const res = await app.inject({ method: 'GET', url: '/mc/v1/identity?limit=1', remoteAddress: '10.9.7.1', headers: { authorization: `${scheme} ${t}` } });
      expect(res.statusCode, `${scheme}: ${res.body}`).toBe(200);
    }
  });

  it('a bearer on the feeds never goes through session resolution; a terminal’s or a browser’s credential gains nothing', async () => {
    const credential = decodeURIComponent(person.cookie.slice(person.cookie.indexOf('=') + 1).split(';')[0]!);
    const [row] = await sql<Array<{ id: string }>>`select id from auth_sessions where token = ${credential.split('.')[0]!}`;
    expect(row).toBeDefined();
    const spy = vi.spyOn(handle.auth.api, 'getSession');
    try {
      expect((await from(app, '10.9.7.2', await newToken(person.userId, ALL))).statusCode).toBe(200);
      expect((await from(app, '10.9.7.2', bogus('session'))).statusCode).toBe(401);
      expect((await from(app, '10.9.7.2', 'short')).statusCode).toBe(401);
      expect((await from(app, '10.9.7.2', credential)).statusCode).toBe(401);
      await sql`update auth_sessions set client_kind = 'terminal' where id = ${row!.id}`;
      expect((await from(app, '10.9.7.3', credential)).statusCode).toBe(401);
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
      await sql`update auth_sessions set client_kind = 'browser' where id = ${row!.id}`;
    }
  });

  it('a malformed token, or one that already missed, is 401 without a lookup and is not counted', async () => {
    for (const t of ['short', 'x'.repeat(201)]) expect((await from(app, '10.9.8.1', t)).statusCode).toBe(401);
    // not `Bearer <b64token>` at all: refused before any route (middleware/auth.ts parseAuthorization)
    for (const t of [`${'a'.repeat(40)} b`, `${'a'.repeat(40)}%`]) expect((await from(app, '10.9.8.1', t)).statusCode).toBe(400);
    expect((await from(app, '10.9.8.1', bogus('once'))).statusCode).toBe(401);
    // a repeat never reaches the limit: well past it, still 401
    for (let i = 0; i < FAILED_LOOKUPS_PER_MINUTE + 5; i++) expect((await from(app, '10.9.8.1', bogus('once'))).statusCode).toBe(401);
    expect((await from(app, '10.9.8.1', await newToken(person.userId, ALL))).statusCode).toBe(200);
  });

  const ALL_LOOKUPS = FAILED_LOOKUPS_PER_MINUTE;

  it('past the limit a miss is 429 with Retry-After; a valid token, seen before or new, is still served; another address is not held up', async () => {
    const seenLive = await newToken(person.userId, ALL);
    expect((await from(app, '10.9.9.9', seenLive)).statusCode).toBe(200);
    // fresh X-Forwarded-For values change nothing: not trusted under TRUST_PROXY=off
    for (let i = 0; i < FAILED_LOOKUPS_PER_MINUTE; i++) expect((await from(app, '10.9.9.9', bogus(i), `203.0.113.${i % 250}`)).statusCode).toBe(401);
    const refused = await from(app, '10.9.9.9', bogus('last'));
    expect(refused.statusCode).toBe(429);
    expect(Number(refused.headers['retry-after'])).toBeGreaterThanOrEqual(1);
    expect(Number(refused.headers['retry-after'])).toBeLessThanOrEqual(60);
    expect(refused.headers['cache-control']).toBe('no-store');
    // a known miss is 401 without a lookup; valid tokens are looked up and served
    expect((await from(app, '10.9.9.9', bogus(1))).statusCode).toBe(401);
    expect((await from(app, '10.9.9.9', seenLive)).statusCode).toBe(200);
    expect((await from(app, '10.9.9.9', await newToken(person.userId, ALL))).statusCode).toBe(200);
    expect((await from(app, '10.9.9.10', await newToken(person.userId, ALL))).statusCode).toBe(200);
  });

  it('every caller on one address (behind a proxy tagave does not trust): a flood of bad tokens never stops a linked app with a valid token', async () => {
    const seen = await newToken(person.userId, ALL);
    expect((await from(app, '172.18.0.2', seen)).statusCode).toBe(200);
    // as issueTokens does for every token it hands out
    const fresh = await newToken(person.userId, ALL);
    markIssued(hashToken(fresh));
    const flood = Array.from({ length: FAILED_LOOKUPS_PER_MINUTE + 200 }, (_, i) => from(app, '172.18.0.2', bogus(`f${i}`)));
    const legit = [from(app, '172.18.0.2', seen), from(app, '172.18.0.2', fresh), from(app, '172.18.0.2', seen)];
    const [bad, good] = await Promise.all([Promise.all(flood), Promise.all(legit)]);
    expect(good.map((r) => r.statusCode)).toEqual([200, 200, 200]);
    expect(bad.every((r) => r.statusCode === 401 || r.statusCode === 429)).toBe(true);
    expect(bad.filter((r) => r.statusCode === 429).length).toBeGreaterThan(0);
    // and after it, still served
    expect((await from(app, '172.18.0.2', fresh)).statusCode).toBe(200);
    expect((await from(app, '172.18.0.2', await newToken(person.userId, ALL))).statusCode).toBe(200);
  });

  it('past the limit one address queues at most MAX_LANE_WAITING lookups: the rest are 429 at once, and a token issued meanwhile is served without waiting', async () => {
    const ip = '172.18.0.3';
    for (let i = 0; i < FAILED_LOOKUPS_PER_MINUTE; i++) expect((await from(app, ip, bogus(`w${i}`))).statusCode).toBe(401);
    let finished = 0;
    const flood = Array.from({ length: MAX_LANE_WAITING * 3 }, (_, i) =>
      from(app, ip, bogus(`x${i}`)).then((r) => {
        finished += 1;
        return r;
      }),
    );
    const fresh = await newToken(person.userId, ALL);
    markIssued(hashToken(fresh));
    const served = await from(app, ip, fresh);
    const doneBefore = finished;
    const bad = await Promise.all(flood);
    expect(served.statusCode).toBe(200);
    // served while the lane was still working through the flood
    expect(doneBefore).toBeLessThan(bad.length);
    expect(bad.every((r) => r.statusCode === 429)).toBe(true);
    expect(bad.every((r) => Number(r.headers['retry-after']) >= 1)).toBe(true);
  });

  it('nothing is served from memory: a revoke, an expiry or a narrowed scope counts on the very next request, even past the limit', async () => {
    const t = await newToken(person.userId, ALL);
    expect((await from(app, '10.9.6.6', t)).statusCode).toBe(200);
    for (let i = 0; i < ALL_LOOKUPS; i++) await from(app, '10.9.6.6', bogus(`m${i}`));
    expect((await from(app, '10.9.6.6', bogus('m-last'))).statusCode).toBe(429);
    // another process changes the row: this one sees it at once
    await sql`update mc_oauth_tokens set scopes = ${['ratings:read']} where access_token_hash = ${hashToken(t)}`;
    expect((await from(app, '10.9.6.6', t)).statusCode).toBe(403);
    await sql`update mc_oauth_tokens set scopes = ${ALL} where access_token_hash = ${hashToken(t)}`;
    expect((await from(app, '10.9.6.6', t)).statusCode).toBe(200);
    await sql`update mc_oauth_tokens set access_expires_at = now() - interval '1 second' where access_token_hash = ${hashToken(t)}`;
    expect((await from(app, '10.9.6.6', t)).statusCode).toBe(401);
    const u = await newToken(person.userId, ALL);
    expect((await from(app, '10.9.6.7', u)).statusCode).toBe(200);
    await sql`update mc_oauth_tokens set revoked_at = now() where access_token_hash = ${hashToken(u)}`;
    expect((await from(app, '10.9.6.7', u)).statusCode).toBe(401);
    // the revoked token's miss is remembered by its own hash: a new token is not affected
    expect((await from(app, '10.9.6.7', u)).statusCode).toBe(401);
    expect((await from(app, '10.9.6.7', await newToken(person.userId, ALL))).statusCode).toBe(200);
  });

  it('an expired or revoked token is refused', async () => {
    expect((await from(app, '10.9.5.5', await newToken(person.userId, ALL, { expired: true }))).statusCode).toBe(401);
    expect((await from(app, '10.9.5.5', await newToken(person.userId, ALL, { revoked: true }))).statusCode).toBe(401);
  });

  it('requests at once each take a slot before their lookup: no more than the limit go through at once, the rest one at a time', async () => {
    const extra = 50;
    const answers = await Promise.all(Array.from({ length: FAILED_LOOKUPS_PER_MINUTE + extra }, (_, i) => from(app, '10.9.7.7', bogus(`c${i}`))));
    const codes = answers.map((r) => r.statusCode);
    expect(codes.filter((c) => c === 401)).toHaveLength(FAILED_LOOKUPS_PER_MINUTE);
    expect(codes.filter((c) => c === 429)).toHaveLength(extra);
  });

  it('behind a trusted proxy the misses count per client; a forged X-Forwarded-For from an untrusted peer is ignored', async () => {
    const proxied = Fastify({ logger: false, trustProxy: fastifyTrustProxy(parseTrustProxy('172.16.0.0/12', () => undefined)) });
    await errorHandler(proxied);
    await proxied.register(createMcFeedRoutes);
    await proxied.ready();
    try {
      for (let i = 0; i < ALL_LOOKUPS; i++) expect((await from(proxied, '172.18.0.2', bogus(`p${i}`), `forged, 198.51.100.7`)).statusCode).toBe(401);
      expect((await from(proxied, '172.18.0.2', bogus('p-last'), '198.51.100.7')).statusCode).toBe(429);
      // another client through the same proxy is not held up
      expect((await from(proxied, '172.18.0.2', await newToken(person.userId, ALL), '198.51.100.8')).statusCode).toBe(200);
      // a peer outside the proxy networks naming 198.51.100.8 is counted as itself
      for (let i = 0; i < ALL_LOOKUPS; i++) expect((await from(proxied, '203.0.113.50', bogus(`q${i}`), '198.51.100.8')).statusCode).toBe(401);
      expect((await from(proxied, '203.0.113.50', bogus('q-last'), '198.51.100.8')).statusCode).toBe(429);
      expect((await from(proxied, '172.18.0.2', bogus('r'), '198.51.100.8')).statusCode).toBe(401);
    } finally {
      await proxied.close();
    }
  });

  it('the gate is the plugin’s: a route there that declares nothing is refused', async () => {
    const gated = Fastify({ logger: false });
    await errorHandler(gated);
    await gated.register(createMcFeedRoutes, {
      extraRoutes: (f: FastifyInstance) => {
        f.get('/mc/v1/dummy', async () => ({ leaked: true }));
        f.get('/mc/v1/dummy-public', { config: { mcPublic: true } }, async () => ({ ok: true }));
        f.get('/mc/v1/dummy-scoped', { config: { mcScope: 'listens:read' } }, async () => ({ ok: true }));
      },
    });
    await gated.ready();
    try {
      const anon = await gated.inject({ method: 'GET', url: '/mc/v1/dummy' });
      expect(anon.statusCode).toBe(401);
      expect(anon.headers['cache-control']).toBe('no-store');
      const withToken = await gated.inject({ method: 'GET', url: '/mc/v1/dummy', headers: { authorization: `Bearer ${token}` } });
      expect(withToken.statusCode).toBe(403);
      expect(withToken.body).not.toContain('leaked');
      expect((await gated.inject({ method: 'GET', url: '/mc/v1/dummy-public' })).statusCode).toBe(200);
      expect((await gated.inject({ method: 'GET', url: '/mc/v1/dummy-scoped' })).statusCode).toBe(401);
      expect((await gated.inject({ method: 'GET', url: '/mc/v1/dummy-scoped', headers: { authorization: `Bearer ${token}` } })).statusCode).toBe(200);
    } finally {
      await gated.close();
    }
  });

  it('serves each provided capability’s JSON Schema, publicly', async () => {
    const res = await get('/mc/v1/schema/ratings.json', null);
    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.json()).toMatchObject({ type: 'object' });
    expect((await get('/mc/v1/schema/critic-scores.json', null)).statusCode).toBe(404);
    expect((await get('/mc/v1/schema/nope.json', null)).statusCode).toBe(404);
  });

  // ── an in-process consumer of the same log ───────────────────────────────

  it('an in-process consumer resumes from its facet_cursors row', async () => {
    const scope = { libraryId, userId: person.userId };
    // read everything there is, and keep the place
    for (;;) {
      const batch = await nextFacetChanges(sql, 'test.consumer', 'album.rating@1', scope, 50);
      await batch.commit();
      if (batch.changes.length < 50) break;
    }
    expect((await nextFacetChanges(sql, 'test.consumer', 'album.rating@1', scope)).changes).toEqual([]);
    await sql`update user_reviews set rating = 2.0 where user_id = ${person.userId} and release_group_id = ${rgA}`;
    const next = await nextFacetChanges(sql, 'test.consumer', 'album.rating@1', scope);
    expect(next.changes.map((c) => [c.key, c.op])).toEqual([[rgA, 'upsert']]);
    // not committed: read again from the same place
    expect((await nextFacetChanges(sql, 'test.consumer', 'album.rating@1', scope)).changes).toHaveLength(1);
    await next.commit();
    expect((await nextFacetChanges(sql, 'test.consumer', 'album.rating@1', scope)).changes).toEqual([]);
    // another consumer starts from the beginning
    expect((await nextFacetChanges(sql, 'other.consumer', 'album.rating@1', scope)).changes.length).toBeGreaterThan(0);
    await sql`update user_reviews set rating = 3.5 where user_id = ${person.userId} and release_group_id = ${rgA}`;
    await sql`delete from facet_cursors where consumer in ('test.consumer', 'other.consumer')`;
  });

  // ── the package's conformance suite, against tagave itself ───────────────

  it('passes runConformance', async () => {
    const injectFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const u = new URL(String(input));
      const res = await app.inject({ method: 'GET', url: u.pathname + u.search, headers: (init?.headers ?? {}) as Record<string, string> });
      const headers = new Headers();
      for (const [k, v] of Object.entries(res.headers)) if (v !== undefined) headers.set(k, Array.isArray(v) ? v.join(', ') : String(v));
      return new Response(res.body, { status: res.statusCode, headers });
    }) as typeof fetch;
    const result = await runConformance({ baseUrl: TEST_PUBLIC_URL, token, fetch: injectFetch });
    expect(result.failures).toEqual([]);
    expect(result.ok).toBe(true);
  });
});
